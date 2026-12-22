import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localTransport } from "@brownie/harness";
import { createFakeCodex, type FakeCodexScenario } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { HarnessAdapter } from "../harnesses/types.ts";
import { specHash } from "../runtime/docker/spec-hash.ts";
import { okSpec, RuntimeHarness } from "./testing/runtime-harness.ts";

/**
 * Spec §8.3: the Codex API-key failures, end to end through the Codex adapter Brownie registers (its driver, mapper
 * and credential hooks) over the fake app-server. Only the start count and the release calls are observed.
 */
const h = new RuntimeHarness();
const released: { ref: string; how: string }[] = [];
let starts = 0;
let stateDir: string;

beforeAll(async () => {
  await h.setup();
  // `<BROWNIE_HOME>/state`: the keys sit at `<BROWNIE_HOME>/state/workspaces/<owner>/keys`.
  stateDir = path.join(mkdtempSync(path.join(tmpdir(), "codex-rt-home-")), "state");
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
    stateDir,
  });
  const codex: HarnessAdapter = {
    ...real,
    driver: {
      start: (spec, opts) => {
        starts += 1;
        return real.driver.start(spec, opts);
      },
    },
    releaseCredential: async (i) => {
      released.push(i);
      await real.releaseCredential?.(i);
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
  // makeRuntime stopped the previous test's runtime first: whatever it released and started is not this test's.
  released.length = 0;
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
  await vi.waitFor(() => expect(released.map((r) => r.how)).toEqual(["stop"]), { timeout: 15_000 });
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

test("a stop empties the credential file; an archive's exit removes it", async () => {
  await runWith("reply");
  await vi.waitFor(async () => expect(starts).toBe(1), { timeout: 15_000 });
  await vi.waitFor(
    async () =>
      expect(
        (
          await h.t
            .sql`select 1 from session_events where agent_id = ${h.agentId} and type = 'turn_end'`
        ).length,
      ).toBe(2), // the turn, then the end-of-loop reminder's
    { timeout: 15_000 },
  );
  await h.rt.stop();
  await vi.waitFor(() => expect(released.map((r) => r.how)).toEqual(["stop"]), { timeout: 15_000 });
  released.length = 0;
  await h.send("again");
  await vi.waitFor(() => expect(starts).toBe(2), { timeout: 15_000 });
  h.rt.markArchived();
  await h.rt.stop();
  await vi.waitFor(() => expect(released.map((r) => r.how)).toEqual(["remove"]), {
    timeout: 15_000,
  });
});

test("the container's mounts don't change when a second Codex process starts", async () => {
  // Two processes of one workspace (B2's owner and a session), each with its own key: the owner's keys/ folder is the
  // one mount, so the container spec (and its hash) is the same whichever process starts it.
  const adapter = createCodexAdapter({
    bins: { host: "x", docker: "x" },
    stateDir,
  });
  const workdir = "/fh/agents/own/workspace";
  const deliver = (ref: string, key: string) =>
    adapter.deliverCredential(
      { kind: "api_key", value: key },
      {
        ref,
        ownerRef: "own",
        workdir,
        processDir: adapter.processDir(workdir, ref, ref === "own"),
      },
    );
  const hashOf = (d: ReturnType<typeof deliver>) =>
    specHash({
      imageId: "sha256:img",
      mounts: [
        { source: workdir, target: workdir, readOnly: false },
        ...d.files.map((f) => ({
          source: f.hostPath,
          target: f.mountTarget,
          readOnly: f.readOnly,
        })),
      ],
      uid: 1000,
      gid: 1000,
      toolsDir: "/fh/state/agents/own/tools",
    });
  const first = deliver("own", "sk-test-FAKE-owner");
  const second = deliver("own-session", "sk-test-FAKE-session");
  expect(hashOf(second)).toBe(hashOf(first));
  // Each process still reads its own key, from its own file in that folder.
  const keys = path.join(stateDir, "workspaces", "own", "keys");
  expect(readFileSync(path.join(keys, "own.json"), "utf8")).toContain("sk-test-FAKE-owner");
  expect(readFileSync(path.join(keys, "own-session.json"), "utf8")).toContain(
    "sk-test-FAKE-session",
  );
});
