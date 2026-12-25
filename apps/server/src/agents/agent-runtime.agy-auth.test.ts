import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { RuntimeDeps } from "./agent-runtime.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { okSpec, RuntimeHarness } from "./testing/runtime-harness.ts";

/**
 * Spec §6 and §16 S9: an Antigravity refusal with `fix: "credentials"` errors the agent in the adapter's words. A
 * rejected key is marked, a lost Google sign-in raises the account's item and its notice row, and a credential that
 * couldn't be read is never marked. The stored error row names the credential the process ran on.
 */
const h = new RuntimeHarness();
beforeAll(async () => {
  await h.setup();
});
afterAll(async () => {
  await h.close();
});

function fakeSignInLost() {
  const raised: [string, string][] = [];
  const signInLost: NonNullable<RuntimeDeps["signInLost"]> = {
    stateOf: async () => ({ marked: false }),
    raise: async (kind: string, account: string) => void raised.push([kind, account]),
    confirm: async () => "good" as const,
  };
  return { raised, signInLost };
}

async function refuse(
  kind: "api_key" | "google",
  code: string,
  o: { signInLost?: RuntimeDeps["signInLost"]; beforeError?: () => void } = {},
) {
  const driver = new FakeDriver();
  const real = createAgyAdapter({ bins: { host: "agy", docker: "/usr/local/bin/agy" } });
  await h.makeRuntime({
    harnesses: createHarnessRegistry([{ ...real, driver }]),
    ...(o.signInLost ? { signInLost: o.signInLost } : {}),
    spec: (a) => ({
      ...okSpec(a),
      bin: "agy",
      harness: { id: "antigravity", permissionMode: "auto" },
    }),
  });
  const id = `cred-${h.agentId}`;
  const name = `agy-${h.agentId}`;
  if (kind === "google")
    await h.t
      .sql`update credentials set harness = 'antigravity', kind = 'google', name = ${name}, value_enc = null, account_key = ${`acct-${h.agentId}`} where id = ${id}`;
  else
    await h.t
      .sql`update credentials set harness = 'antigravity', kind = 'api_key', name = ${name} where id = ${id}`;
  await h.send("Say hello.");
  await vi.waitFor(() => expect(driver.last).toBeDefined());
  o.beforeError?.();
  driver.last.emit(ev.session(), ev.turn(), {
    type: "error",
    source: "api",
    code,
    fix: "credentials",
    message: "Authentication required",
  });
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"));
  await h.rt.settled();
}

const agentRow = async () => {
  const [r] = await h.t.sql`select status, last_error from agents where id = ${h.agentId}`;
  return r;
};
const rejectedAt = async () => {
  const [r] = await h.t.sql`select rejected_at from credentials where id = ${`cred-${h.agentId}`}`;
  return r?.rejected_at;
};
const stored = async (type: string) =>
  (
    await h.t
      .sql`select payload from session_events where agent_id = ${h.agentId} and type = ${type} order by seq`
  ).map((r) => r.payload);

test("a rejected Gemini key errors the agent, marks the key and names it on the error row", async () => {
  await refuse("api_key", "agy_key_rejected");
  expect((await agentRow())?.last_error).toBe("Google rejected this key.");
  expect(await rejectedAt()).not.toBeNull();
  expect(await stored("error")).toEqual([
    expect.objectContaining({
      code: "agy_key_rejected",
      credential: { name: `agy-${h.agentId}`, kind: "api_key" },
    }),
  ]);
});

test("a lost Google sign-in errors the agent, raises the account's item and adds its notice row; nothing is rejected", async () => {
  const f = fakeSignInLost();
  await refuse("google", "agy_sign_in", { signInLost: f.signInLost });
  const name = `agy-${h.agentId}`;
  expect((await agentRow())?.last_error).toBe(
    `Antigravity credential ${name} needs you to sign in again.`,
  );
  await vi.waitFor(() => expect(f.raised).toEqual([["google", `acct-${h.agentId}`]]));
  expect(await rejectedAt()).toBeNull();
  expect(await stored("notice")).toEqual([
    expect.objectContaining({ nativeType: "google_sign_in_lost", level: "warning" }),
  ]);
  expect(await stored("error")).toEqual([
    expect.objectContaining({ code: "agy_sign_in", credential: { name, kind: "google" } }),
  ]);
});

test("a sign-in refusal whose credential can't be read errors the agent and marks nothing", async () => {
  const f = fakeSignInLost();
  await refuse("google", "agy_sign_in", {
    signInLost: f.signInLost,
    beforeError: () => {
      vi.spyOn(h.store, "credentialIdentity").mockRejectedValue(new Error("db down"));
    },
  });
  vi.restoreAllMocks();
  expect(await rejectedAt()).toBeNull();
  expect(f.raised).toEqual([]);
  expect(await stored("error")).toEqual([
    expect.not.objectContaining({ credential: expect.anything() }),
  ]);
});
