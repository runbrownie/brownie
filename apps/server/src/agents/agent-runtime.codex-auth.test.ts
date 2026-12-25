import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localTransport } from "@brownie/harness";
import { createFakeCodex, type FakeCodexScenario } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { HarnessAdapter } from "../harnesses/types.ts";
import type { RuntimeDeps } from "./agent-runtime.ts";
import { SignInLostStartError } from "./errors.ts";
import { okSpec, RuntimeHarness } from "./testing/runtime-harness.ts";

/**
 * Spec §8.3, Review Focus 5: a ChatGPT credential's auth failure restarts the agent once, silently; a second one before
 * any successful turn errors it with "sign in again". Over the Codex adapter and the fake app-server, no network. Start
 * N runs the Nth scenario (the last one repeats), all on one thread store so the restart resumes the same thread.
 */
const h = new RuntimeHarness();
let starts = 0;
const tmpDirs: string[] = [];

beforeAll(async () => {
  await h.setup();
});
afterAll(async () => {
  await h.close();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const AUTH_FAIL = "auth-failure";
const REPLY = "reply";

async function runWith(
  kind: "chatgpt" | "api_key",
  scenarios: (string | FakeCodexScenario)[],
  o: { signInLost?: RuntimeDeps["signInLost"]; accountEtag?: string } = {},
) {
  const fakes: ReturnType<typeof createFakeCodex>[] = [];
  for (const scenario of scenarios) {
    const f = createFakeCodex({ scenario });
    tmpDirs.push(f.dir);
    const first = fakes[0];
    if (first) {
      rmSync(path.join(f.dir, "threads"), { recursive: true, force: true });
      symlinkSync(path.join(first.dir, "threads"), path.join(f.dir, "threads"));
    }
    fakes.push(f);
  }
  const real = createCodexAdapter({
    bins: { host: fakes[0]?.bin ?? "", docker: fakes[0]?.bin ?? "" },
  });
  const codex: HarnessAdapter = {
    ...real,
    driver: {
      start: (spec, opts) => {
        const bin = fakes[Math.min(starts, fakes.length - 1)]?.bin ?? spec.bin;
        starts += 1;
        return real.driver.start({ ...spec, bin }, opts);
      },
    },
  };
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-auth-"));
  tmpDirs.push(cwd);
  await h.makeRuntime({
    ...(o.signInLost ? { signInLost: o.signInLost } : {}),
    harnesses: createHarnessRegistry([codex]),
    transport: localTransport,
    spec: (a) => ({
      ...okSpec(a),
      cwd,
      bin: fakes[0]?.bin ?? "",
      env: { PATH: process.env.PATH ?? "" },
      harness: { id: "codex", permissionMode: "bypass" },
      ...(o.accountEtag ? { accountEtag: o.accountEtag } : {}),
    }),
  });
  await h.rt.settled();
  starts = 0;
  h.forwarded.length = 0;
  const id = `cred-${h.agentId}`;
  if (kind === "chatgpt") {
    await h.t.sql`update credentials set name = name || id where name = 'team-chatgpt'`;
    await h.t
      .sql`update credentials set kind = 'chatgpt', harness = 'codex', name = 'team-chatgpt', value_enc = null, account_key = ${`acct-${h.agentId}`} where id = ${id}`;
  } else await h.t.sql`update credentials set kind = 'api_key', harness = 'codex' where id = ${id}`;
  await h.send("Say hello.");
}

const agentRow = async () => {
  const [r] = await h.t.sql`select status, last_error from agents where id = ${h.agentId}`;
  return r;
};
const credRow = async () => {
  const [r] = await h.t.sql`select rejected_at from credentials where id = ${`cred-${h.agentId}`}`;
  return r;
};
const started = async () =>
  (
    await h.t
      .sql`select payload from session_events where agent_id = ${h.agentId} and type = 'process_started' order by seq`
  ).map((r) => (r.payload as { reason?: string }).reason);
const turnEnds = async () =>
  (
    await h.t
      .sql`select 1 from session_events where agent_id = ${h.agentId} and type = 'turn_end' and payload->>'isError' = 'false'`
  ).length;
const erroredFrames = () =>
  h.frames.filter((f) => f.type === "agent_status" && JSON.stringify(f).includes('"errored"'));

test("a chatgpt agent's first auth failure restarts it once with no Errored status and no Inbox item", async () => {
  await runWith("chatgpt", [AUTH_FAIL, REPLY]);
  await vi.waitFor(async () => expect(await turnEnds()).toBe(1), { timeout: 20_000 });
  expect(starts).toBe(2);
  expect(await started()).toEqual(["message", "auth_retry"]);
  expect(erroredFrames()).toEqual([]);
  expect((await agentRow())?.status).not.toBe("errored");
  expect(h.forwarded.filter((f) => f.fact === "errored")).toEqual([]);
  expect((await credRow())?.rejected_at).toBeNull();
});

test("a second auth failure before any successful turn errors the agent with Sign in again", async () => {
  await runWith("chatgpt", [AUTH_FAIL]);
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 20_000,
  });
  const msg = "Codex credential team-chatgpt needs you to sign in again.";
  expect((await agentRow())?.last_error).toBe(msg);
  await vi.waitFor(() =>
    expect(h.forwarded.find((f) => f.fact === "errored")?.body).toContain(msg),
  );
  expect(starts).toBe(2);
  expect(await started()).toEqual(["message", "auth_retry"]);
  // An unmatched 401 never marks a ChatGPT sign-in: only the server's refresh marks it, and only as lost.
  expect((await credRow())?.rejected_at).toBeNull();
});

test("a successful turn resets the one-restart allowance", async () => {
  await runWith("chatgpt", [AUTH_FAIL, REPLY, AUTH_FAIL, REPLY]);
  await vi.waitFor(async () => expect(await turnEnds()).toBe(1), { timeout: 20_000 });
  await h.rt.stop();
  await h.send("again");
  await vi.waitFor(async () => expect(await turnEnds()).toBe(2), { timeout: 20_000 });
  expect(starts).toBe(4);
  expect((await agentRow())?.status).not.toBe("errored");
  expect(erroredFrames()).toEqual([]);
  expect(h.forwarded.filter((f) => f.fact === "errored")).toEqual([]);
});

test("an API-key agent's auth failure errors at once", async () => {
  await runWith("api_key", [AUTH_FAIL, REPLY]);
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 20_000,
  });
  expect((await agentRow())?.last_error).toBe("OpenAI rejected this key.");
  expect(starts).toBe(1);
  expect(await started()).toEqual(["message"]);
});

test("an auth failure arriving while a stop is in flight neither overrides it nor errors the agent", async () => {
  await runWith("chatgpt", [REPLY]);
  // The turn, then the end-of-loop reminder's (no restart in between).
  await vi.waitFor(async () => expect(await turnEnds()).toBe(2), { timeout: 20_000 });
  type Internals = {
    proc: unknown;
    stopping: boolean;
    afterExit: { kind: string } | undefined;
    authRestarted: boolean;
    credentialFailure(proc: unknown, e: unknown, identity: unknown): Promise<boolean>;
  };
  const rt = h.rt as unknown as Internals;
  const before = { stopping: rt.stopping, afterExit: rt.afterExit };
  rt.stopping = true;
  rt.afterExit = { kind: "hibernate" };
  const e = { type: "error", source: "turn", message: "401", code: "auth", fix: "credentials" };
  const startsBefore = starts;
  // The runtime's job queue serializes this in production; calling it directly is enough to see the guard.
  const identity = await h.store.credentialIdentity(`cred-${h.agentId}`);
  expect(await rt.credentialFailure(rt.proc, e, identity)).toBe(true);
  expect(rt.afterExit).toEqual({ kind: "hibernate" });
  expect(rt.authRestarted).toBe(false);
  expect((await agentRow())?.status).not.toBe("errored");
  expect(starts).toBe(startsBefore);
  rt.stopping = before.stopping;
  rt.afterExit = before.afterExit;
});

/** Codex's permanent refresh failure for a refresh token already used (Codex 0.179.0, verbatim). */
const REUSED: FakeCodexScenario = {
  onTurn: [
    { emit: { fixture: "synthetic/auth-failure", lines: [1, 4] } },
    {
      notify: {
        method: "error",
        params: {
          error: {
            message:
              "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
            codexErrorInfo: "unauthorized",
            additionalDetails: null,
          },
          willRetry: false,
          threadId: "$THREAD",
          turnId: "$TURN",
        },
      },
    },
    { emit: { fixture: "synthetic/auth-failure", lines: [8, 9] } },
  ],
};

/** A `SignInLost` whose `confirm` answers `verdict`, recording what it was asked and what it raised. */
function fakeSignInLost(verdict: "stale" | "good" | "lost") {
  const confirmed: [string, string | undefined][] = [];
  const raised: string[] = [];
  return {
    confirmed,
    raised,
    signInLost: {
      stateOf: async () => ({ marked: false }),
      raise: async (_kind: string, account: string) => void raised.push(account),
      // A server refresh that finds the sign-in lost raises the item itself (`ChatgptRefresh.onLost`).
      confirm: async (account: string, etag: string | undefined) => {
        confirmed.push([account, etag]);
        if (verdict === "lost") raised.push(account);
        return verdict;
      },
    },
  };
}

test("a refresh failure the server's refresh confirms errors the agent at once, with its notice row and the account's Inbox item", async () => {
  const f = fakeSignInLost("lost");
  await runWith("chatgpt", [REUSED, REPLY], { signInLost: f.signInLost, accountEtag: "etag-1" });
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 20_000,
  });
  expect((await agentRow())?.last_error).toBe(
    "Codex credential team-chatgpt needs you to sign in again.",
  );
  // Weighed by the etag the process started with.
  expect(f.confirmed).toEqual([[`acct-${h.agentId}`, "etag-1"]]);
  // No silent restart: the sign-in is gone.
  expect(starts).toBe(1);
  await vi.waitFor(() => expect(f.raised).toEqual([`acct-${h.agentId}`]));
  const notices = await h.t
    .sql`select payload from session_events where agent_id = ${h.agentId} and type = 'notice'`;
  expect(notices.map((r) => r.payload)).toEqual([
    expect.objectContaining({
      nativeType: "chatgpt_sign_in_lost",
      level: "warning",
      text: "ChatGPT sign-in for team-chatgpt expired, sign in again",
    }),
  ]);
});

test.each(["stale", "good"] as const)(
  "a refresh failure the server finds %s restarts the agent once and marks nothing",
  async (verdict) => {
    const f = fakeSignInLost(verdict);
    await runWith("chatgpt", [REUSED, REPLY], { signInLost: f.signInLost, accountEtag: "etag-1" });
    await vi.waitFor(async () => expect(await turnEnds()).toBe(1), { timeout: 20_000 });
    expect(f.confirmed).toEqual([[`acct-${h.agentId}`, "etag-1"]]);
    expect(starts).toBe(2);
    expect(await started()).toEqual(["message", "auth_retry"]);
    expect(f.raised).toEqual([]);
    expect((await credRow())?.rejected_at).toBeNull();
    const notices = await h.t
      .sql`select 1 from session_events where agent_id = ${h.agentId} and type = 'notice'`;
    expect(notices).toEqual([]);
  },
);

test("a second refresh failure on an unchanged file, after the server's refresh failed only for now, errors the agent and leaves the credential unmarked", async () => {
  const f = fakeSignInLost("good");
  await runWith("chatgpt", [REUSED], { signInLost: f.signInLost, accountEtag: "etag-1" });
  await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
    timeout: 20_000,
  });
  expect(f.confirmed).toEqual([
    [`acct-${h.agentId}`, "etag-1"],
    [`acct-${h.agentId}`, "etag-1"],
  ]);
  expect(starts).toBe(2);
  expect(f.raised).toEqual([]);
  await h.rt.settled();
  expect((await credRow())?.rejected_at).toBeNull();
});

test("a start that finds the account file unusable errors the agent with the same quiet notice row", async () => {
  await runWith("chatgpt", [REPLY]);
  await vi.waitFor(async () => expect(await turnEnds()).toBe(2), { timeout: 20_000 });
  await h.rt.stop();
  const message = "The ChatGPT sign-in for this credential is gone. Sign in again.";
  h.startError = new SignInLostStartError(message, message, "team-chatgpt");
  try {
    // The start's error reaches the sender too.
    await expect(h.send("again")).rejects.toThrow(message);
    await vi.waitFor(async () => expect((await agentRow())?.status).toBe("errored"), {
      timeout: 20_000,
    });
  } finally {
    h.startError = undefined;
  }
  expect((await agentRow())?.last_error).toBe(message);
  const notices = await h.t
    .sql`select payload from session_events where agent_id = ${h.agentId} and type = 'notice'`;
  expect(notices.map((r) => r.payload)).toEqual([
    expect.objectContaining({
      nativeType: "chatgpt_sign_in_lost",
      level: "warning",
      text: "ChatGPT sign-in for team-chatgpt expired, sign in again",
    }),
  ]);
});
