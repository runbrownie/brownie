import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localTransport } from "@brownie/harness";
import { createFakeCodex, type FakeCodexScenario } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { HarnessAdapter } from "../harnesses/types.ts";
import { okSpec, RuntimeHarness } from "./testing/runtime-harness.ts";

/**
 * Spec §8.3: the Codex API-key failures, end to end through the Codex adapter Brownie registers (its driver, mapper
 * and credential hooks) over the fake app-server. Only the start count is observed.
 */
const h = new RuntimeHarness();
let starts = 0;

beforeAll(async () => {
  await h.setup();
});
afterAll(() => h.close());

async function runWith(scenario: string | FakeCodexScenario) {
  const fake = createFakeCodex({ scenario });
  // The runtime (and so the fake) stops before the fake's folder goes, or the removal races its writes (#285).
  onTestFinished(async () => {
    await h.rt?.stop(); // undefined when makeRuntime failed in the first test
    fake.cleanup();
  });
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-rt-"));
  const real = createCodexAdapter({
    bins: { host: fake.bin, docker: fake.bin },
  });
  const codex: HarnessAdapter = {
    ...real,
    driver: {
      start: (spec, opts) => {
        starts += 1;
        return real.driver.start(spec, opts);
      },
    },
  };
  await h.makeRuntime({
    harnesses: createHarnessRegistry([codex]),
    transport: localTransport,
    spec: (a) => ({
      ...okSpec(a),
      cwd,
      bin: fake.bin,
      env: { PATH: process.env.PATH ?? "" },
      harness: { id: "codex", permissionMode: "bypass" },
    }),
  });
  await h.rt.settled();
  // makeRuntime stopped the previous test's runtime first: whatever it started is not this test's.
  starts = 0;
  await h.send("Say hello.");
}

const agentRow = async () => {
  const [r] = await h.t
    .sql`select status, last_error, error_kind from agents where id = ${h.agentId}`;
  return r;
};
const credRow = async () => {
  const [r] = await h.t
    .sql`select rejected_at, last_error, rate_limited_until, rate_limit_exact from credentials where id = ${`cred-${h.agentId}`}`;
  return r;
};

test("spend-limit: the agent goes Errored with the spend-limit copy, and nothing retries it", async () => {
  await runWith("spend-limit");
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 15_000,
  });
  const r = await agentRow();
  expect(r?.last_error).toBe(
    `OpenAI spend limit reached for this key. Raise it on platform.openai.com, then restart @dev${h.agentId.slice(1)}.`,
  );
  expect(starts).toBe(1);
  expect((await credRow())?.rejected_at).toBeNull();
});

test("auth-failure with an API key: 'OpenAI rejected this key.' and the credential is marked rejected", async () => {
  await runWith("auth-failure");
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 15_000,
  });
  expect((await agentRow())?.last_error).toBe("OpenAI rejected this key.");
  // The runtime errors the agent first and marks the credential after: waited for, not read once.
  await vi.waitFor(async () => expect((await credRow())?.rejected_at).not.toBeNull());
  expect((await credRow())?.last_error).toBe("OpenAI rejected this key.");
  expect(starts).toBe(1);
});

test("rateLimitExceeded: rate_limited and the credential pause with the 30-minute fallback; not Errored", async () => {
  const before = Date.now();
  await runWith({ onTurn: [{ emit: { fixture: "synthetic/rate-limit", lines: [1, 7] } }] });
  await vi.waitFor(async () => expect((await credRow())?.rate_limited_until).not.toBeNull(), {
    timeout: 15_000,
  });
  const c = await credRow();
  expect(c?.rate_limit_exact).toBe(false);
  const until = new Date(c?.rate_limited_until).getTime();
  expect(until).toBeGreaterThan(before + 29 * 60_000);
  expect(until).toBeLessThan(Date.now() + 31 * 60_000);
  expect((await agentRow())?.status).not.toBe("errored");
});
