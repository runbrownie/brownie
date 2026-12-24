import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  createFakeCodex,
  type FakeCodexLogEntry,
  type FakeCodexScenario,
} from "@brownie/harness/testing";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hostMountPoint } from "../../drive/mount-config.ts";
import { makeTestApp, runtimeOf } from "../../test/helpers.ts";

/**
 * The Codex harness assembled (plan Task 10): the registered adapter, the real driver and mapper, the local transport
 * and real Postgres, against the fake `codex app-server`. Each test seeds its own agent, so each starts its own process,
 * which reads the scenario written just before.
 */
const HELLO = { emit: { fixture: "main", lines: [40, 51] as [number, number] } };
const fake = createFakeCodex({ scenario: { onTurn: [HELLO] } });
const scenario = (s: FakeCodexScenario) =>
  writeFileSync(path.join(fake.dir, "scenario.json"), JSON.stringify(s));

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
beforeAll(async () => {
  // The server's fetch is the global one, which the API-key test below stubs.
  t = await makeTestApp({ env: { BROWNIE_CODEX_BIN: fake.bin }, fetch: (...a) => fetch(...a) });
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(async () => {
  try {
    await t?.close();
  } finally {
    fake.cleanup();
  }
});

const until = async (pred: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};
const seed = async (handle: string) => {
  const row = await t.seedAgent({ handle, harness: "codex", credentialValue: "sk-test-FAKE" });
  return { id: row.id, ref: t.seededRef(handle) };
};
const send = async (ref: string, body: string) =>
  t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [ref], body, urgent: false },
  });
type Ev = { type: string } & Record<string, unknown>;
const events = async (id: string): Promise<Ev[]> =>
  (await t.app.store.after(id, 0, 1000)).map((e) => e.event as Ev);
const types = async (id: string) => (await events(id)).map((e) => e.type);
const sessionId = async (id: string) =>
  (await t.sql`select session_id from agents where id = ${id}`)[0]?.session_id ?? null;
const rpcs = (method: string) =>
  fake
    .log()
    .filter(
      (e): e is Extract<FakeCodexLogEntry, { kind: "rpc" }> =>
        e.kind === "rpc" && e.method === method,
    );
const statusOf = async (ref: string) =>
  (await t.app.inject({ method: "GET", url: `/api/agents/${ref}`, headers: { cookie } })).json()
    .agent.status;

test("the harness list reports Codex installed when BROWNIE_CODEX_BIN answers", async () => {
  const res = await t.app.inject({ method: "GET", url: "/api/harnesses", headers: { cookie } });
  expect(
    res.json().harnesses.map((h: { id: string; installed: boolean }) => [h.id, h.installed]),
  ).toEqual([
    ["claude", true],
    ["codex", true],
    ["antigravity", false],
  ]);
});

test("a message: message_in, turn_started, assistant_text, turn_end; session_id is the thread id only after the first turn", async () => {
  scenario({ onTurn: [{ sleep: 600 }, HELLO] });
  const a = await seed("cx-msg");
  const before = rpcs("thread/start").length;
  expect((await send(a.ref, "hello")).statusCode).toBe(202);
  // The thread exists, its first turn hasn't started: nothing to resume yet (F5).
  await until(() => rpcs("turn/start").length > 0 && rpcs("thread/start").length > before);
  expect(await sessionId(a.id)).toBeNull();
  await until(async () => (await types(a.id)).includes("turn_end"));
  const seen = await types(a.id);
  for (const ty of ["message_in", "session_started", "turn_started", "assistant_text", "turn_end"])
    expect(seen, ty).toContain(ty);
  expect(seen.indexOf("message_in")).toBeLessThan(seen.indexOf("turn_started"));
  expect(seen.indexOf("turn_started")).toBeLessThan(seen.indexOf("assistant_text"));
  expect(seen.indexOf("assistant_text")).toBeLessThan(seen.indexOf("turn_end"));
  // No startup status reported: the Brownie MCP check doesn't fire.
  expect(seen).not.toContain("mcp_unavailable");
  const started = (await events(a.id)).find((e) => e.type === "session_started");
  expect(started).toMatchObject({ harness: "codex", harnessVersion: "0.172.0" });
  const thread = started?.sessionId as string;
  expect(thread).toMatch(/^[0-9a-f-]{36}$/);
  expect(await sessionId(a.id)).toBe(thread);
  // The start's settings, always (global constraints), and the envelope as the input.
  const threadStart = rpcs("thread/start").at(-1)?.params as Record<string, unknown>;
  expect(threadStart).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  expect(threadStart).not.toHaveProperty("model");
  const turn = rpcs("turn/start")[0]?.params as { input: { text: string }[] }; // the second is the end-of-loop reminder
  expect(turn.input[0]?.text).toMatch(/^<brownie-message from=.*>\nhello\n<\/brownie-message>$/);
  // The key never reaches Codex's env.
  const start = fake
    .log()
    .filter((e) => e.kind === "start")
    .at(-1);
  // CODEX_HOME is the agent's folder on the drive; with the app's fake drive nothing is mounted, so its root is
  // `<BROWNIE_HOME>/drive/<ref>` (`HostIsolation.paths`).
  const ref = t.seededRef("cx-msg");
  expect(start?.kind === "start" && start.env.CODEX_HOME).toBe(
    path.join(hostMountPoint(ref, t.home), "agents", ref, ".codex-home"),
  );
  expect(JSON.stringify(start)).not.toContain("sk-test-FAKE");
});

test("a stop, then the next message resumes the same thread (thread/resume with that id)", async () => {
  scenario({ onTurn: [HELLO] });
  const a = await seed("cx-resume");
  await send(a.ref, "hello");
  await until(async () => (await sessionId(a.id)) !== null);
  await until(async () => (await statusOf(a.ref)) === "idle");
  const thread = await sessionId(a.id);
  await (await runtimeOf(t.app, "cx-resume"))?.stop();
  const resumes = rpcs("thread/resume").length;
  await send(a.ref, "again");
  await until(() => rpcs("thread/resume").length > resumes);
  expect(rpcs("thread/resume").at(-1)?.params).toMatchObject({
    threadId: thread,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  });
  await until(async () => (await types(a.id)).filter((x) => x === "turn_end").length === 2);
  expect(await sessionId(a.id)).toBe(thread);
});

test("interrupt mid-shell: the shell call's interrupted result and turn_end aborted", async () => {
  scenario({
    onTurn: [
      { emit: { fixture: "main", lines: [177, 178] } },
      { emit: { fixture: "main", lines: [203, 219] } },
      { hang: true },
    ],
    onInterrupt: [{ emit: { fixture: "main", lines: [228, 231] } }],
  });
  const a = await seed("cx-int");
  await send(a.ref, "run sleep");
  await until(async () =>
    (await events(a.id)).some(
      (e) => e.type === "tool_call" && (e.args as { op?: string })?.op === "shell",
    ),
  );
  const res = await t.app.inject({
    method: "POST",
    url: `/api/agents/${a.ref}/interrupt`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(202);
  await until(async () => (await types(a.id)).includes("turn_end"));
  expect(rpcs("turn/interrupt")).toHaveLength(1);
  const ev = await events(a.id);
  const call = ev.find(
    (e) => e.type === "tool_call" && (e.args as { op?: string })?.op === "shell",
  );
  expect(ev.find((e) => e.type === "tool_result" && e.callId === call?.callId)).toMatchObject({
    isError: true,
    detail: { op: "shell", interrupted: true },
  });
  expect(ev.find((e) => e.type === "turn_end")).toMatchObject({
    isError: true,
    terminalReason: "aborted",
  });
});

test("a message during a compaction is held, and delivered after it", async () => {
  scenario({
    onTurn: [HELLO],
    onCompact: [{ sleep: 700 }, { emit: { fixture: "synthetic/compact", lines: [1, 8] } }],
  });
  const a = await seed("cx-compact");
  await send(a.ref, "hello");
  await until(async () => (await statusOf(a.ref)) === "idle");
  const turns = rpcs("turn/start").length;
  const compact = await t.app.inject({
    method: "POST",
    url: `/api/agents/${a.ref}/input`,
    headers: { cookie },
    payload: { text: "/compact", clientMessageId: crypto.randomUUID() },
  });
  expect(compact.statusCode).toBeLessThan(300);
  await until(() => rpcs("thread/compact/start").length > 0);
  expect((await send(a.ref, "after the compact")).statusCode).toBe(202);
  // Held: nothing reaches Codex while it compacts.
  await new Promise((r) => setTimeout(r, 200));
  expect(rpcs("turn/start").length + rpcs("turn/steer").length).toBe(turns);
  await until(() => rpcs("turn/start").length > turns, 15_000);
  const lastTurn = rpcs("turn/start").at(-1)?.params as { input: { text: string }[] };
  expect(lastTurn.input[0]?.text).toContain("after the compact");
  // Delivered after the compaction's turn ended: compacted, its turn_end, then the message's turn. Each message
  // also earns an end-of-loop reminder turn: hello, its reminder, the compaction, the message, its reminder.
  await until(async () => (await types(a.id)).filter((x) => x === "turn_end").length === 5);
  const seen = await types(a.id);
  const compacted = seen.indexOf("compacted");
  expect(compacted).toBeGreaterThan(seen.indexOf("control"));
  expect(seen.indexOf("turn_end", compacted)).toBeLessThan(seen.lastIndexOf("message_in"));
});

test("mcp_unavailable when Codex reports the Brownie MCP server failed at startup", async () => {
  scenario({
    onTurn: [
      {
        notify: {
          method: "mcpServer/startupStatus/updated",
          params: {
            threadId: "$THREAD",
            name: "brownie",
            environmentId: null,
            status: "failed",
            error: "connection refused",
            failureReason: null,
          },
        },
      },
      HELLO,
    ],
  });
  const a = await seed("cx-mcp");
  await send(a.ref, "hello");
  await until(async () => (await types(a.id)).includes("turn_end"));
  const seen = await types(a.id);
  expect(seen).toContain("mcp_unavailable");
  expect(seen.indexOf("session_started")).toBeLessThan(seen.indexOf("mcp_unavailable"));
});

describe("through the routes", () => {
  const put = async (ref: string, files: Record<string, string>) => {
    const read = (
      await t.app.inject({ method: "GET", url: `/api/agents/${ref}/config`, headers: { cookie } })
    ).json().files as Record<string, { hash: string | null }>;
    return t.app.inject({
      method: "PUT",
      url: `/api/agents/${ref}/configure`,
      headers: { cookie },
      payload: {
        files: Object.fromEntries(
          Object.entries(files).map(([f, content]) => [
            f,
            { content, baseHash: read[f]?.hash ?? null },
          ]),
        ),
      },
    });
  };
  const issues = (res: { json(): { error?: { issues?: { message: string }[] } } }) =>
    (res.json().error?.issues ?? []).map((i) => i.message);

  test("a settings.json in a Codex config is refused; permission_mode is an unknown field", async () => {
    const a = await seed("cx-files");
    const settings = await put(a.ref, { "settings.json": "{}\n" });
    expect(settings.statusCode).toBe(400);
    expect(issues(settings)).toEqual([
      "Codex agents don't use settings.json. Their permissions are in codex.toml.",
    ]);
    const yaml = (
      await t.app.inject({ method: "GET", url: `/api/agents/${a.ref}/config`, headers: { cookie } })
    ).json().files["agent.yaml"].content as string;
    // The seeded agent.yaml is JSON (valid YAML): the same mapping plus the Claude-only key.
    const mode = await put(a.ref, {
      "agent.yaml": JSON.stringify({ ...JSON.parse(yaml), permission_mode: "auto" }),
    });
    expect(mode.statusCode).toBe(400);
    expect(issues(mode)).toEqual(["Unknown field."]);
    // codex.toml is the Codex agent's own file: written, and read back.
    const toml = 'forbidden_commands = [["git", "push", "--force"]]\n';
    expect((await put(a.ref, { "codex.toml": toml })).statusCode).toBe(200);
    const after = (
      await t.app.inject({ method: "GET", url: `/api/agents/${a.ref}/config`, headers: { cookie } })
    ).json();
    expect(after.files["codex.toml"].content).toBe(toml);
  });

  test("POST /api/credentials: a Codex API key is verified against OpenAI and stored; an OAuth token is a 400", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { status: 200 });
    });
    try {
      const res = await t.app.inject({
        method: "POST",
        url: "/api/credentials",
        headers: { cookie },
        payload: { harness: "codex", kind: "api_key", name: "openai", value: "sk-test-FAKE" },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().credential).toMatchObject({
        name: "openai",
        harness: "codex",
        kind: "api_key",
      });
      expect(res.body).not.toContain("sk-test-FAKE");
      expect(calls).toEqual([
        { url: "https://api.openai.com/v1/models", auth: "Bearer sk-test-FAKE" },
      ]);
      const oauth = await t.app.inject({
        method: "POST",
        url: "/api/credentials",
        headers: { cookie },
        payload: { harness: "codex", kind: "oauth_token", name: "codex-oauth", value: "x" },
      });
      expect(oauth.statusCode).toBe(400);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("BROWNIE_CODEX_BIN pointing at a missing file", () => {
  test("the harness list reports Codex unavailable, and a Codex create is refused", async () => {
    // The test default: BROWNIE_CODEX_BIN names a file that doesn't exist.
    const w = await makeTestApp();
    try {
      const c = (await w.signUpUser({ handle: "or" })).cookie;
      const list = await w.app.inject({
        method: "GET",
        url: "/api/harnesses",
        headers: { cookie: c },
      });
      expect(
        list.json().harnesses.map((h: { id: string; installed: boolean }) => [h.id, h.installed]),
      ).toEqual([
        ["claude", true],
        ["codex", false],
        ["antigravity", false],
      ]);
      const me = (
        await w.app.inject({ method: "GET", url: "/api/me", headers: { cookie: c } })
      ).json();
      const create = await w.app.inject({
        method: "POST",
        url: "/api/agents",
        headers: { cookie: c },
        payload: { harness: "codex", handle: "cx-new", reportsTo: me.ref },
      });
      expect(create.statusCode).toBe(409);
      expect(create.json().error).toMatchObject({
        code: "harness_not_installed",
        message: "Codex isn't installed on this server.",
      });
    } finally {
      await w.close();
    }
  });
});
