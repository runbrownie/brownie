import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { afterEach, expect, test } from "vitest";
import { SECRETS_UNAUTHORIZED } from "../secrets/agent-fetch.ts";
import { LISTENER_ROUTES, LISTENER_UPGRADES, startAgentListener } from "./listener.ts";
import { AgentTokens } from "./tokens.ts";

const log = {
  fatal() {},
  trace() {},
  silent() {},
  level: "info",
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return log;
  },
} as never;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function start(over: Partial<Parameters<typeof startAgentListener>[0]> = {}) {
  const tokens = new AgentTokens();
  const seen: string[] = [];
  const l = await startAgentListener({
    hosts: ["127.0.0.1"],
    port: 0,
    allowedSources: ["127.0.0.0/8", "::1/128"],
    version: "9.9.9",
    serverId: async () => "11111111-2222-4333-8444-555555555555",
    tokens,
    isEnded: async () => false,
    mcp: async (_r, id) => {
      seen.push(id);
      return new Response("{}", { status: 200 });
    },
    secrets: async () => ({ ok: true, secrets: [] }),
    gitCredential: async () => undefined,
    harnessHook: () => {},
    log,
    ...over,
  });
  closers.push(l.close);
  return { url: `http://127.0.0.1:${l.port}`, tokens, seen, routes: l.routes };
}

async function startOnPort() {
  const r = await start();
  return { ...r, port: Number(new URL(r.url).port) };
}

test("401 before MCP without or with a bad token; 200 with a valid one", async () => {
  const { url, tokens, seen } = await start();
  expect((await fetch(`${url}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
  expect(
    (
      await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer x" },
        body: "{}",
      })
    ).status,
  ).toBe(401);
  expect(seen).toEqual([]);
  const { token } = tokens.mint("ag1");
  expect(
    (
      await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      })
    ).status,
  ).toBe(200);
  expect(seen).toEqual(["ag1"]);
});
test("Origin → 403, GET/DELETE /mcp → 405, status has no DB and no auth", async () => {
  const { url, tokens } = await start();
  const { token } = tokens.mint("ag1");
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, origin: "http://evil" },
    body: "{}",
  });
  expect(r.status).toBe(403);
  expect(await r.json()).toEqual({
    error: { code: "forbidden_origin", message: "Origin not allowed" },
  });
  expect(
    (await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status,
  ).toBe(405);
  expect(
    (await fetch(`${url}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } }))
      .status,
  ).toBe(405);
  expect(await (await fetch(`${url}/api/status`)).json()).toEqual({
    version: "9.9.9",
    serverId: "11111111-2222-4333-8444-555555555555",
  });
});
test("an ended (archived or terminated) agent's token is refused", async () => {
  const { url, tokens } = await start({ isEnded: async () => true });
  const { token } = tokens.mint("ag1");
  expect(
    (
      await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      })
    ).status,
  ).toBe(401);
});
test("the listener accepts a source inside an allowed range and refuses one outside", async () => {
  const inside = await start({ allowedSources: ["127.0.0.0/24"] });
  expect((await fetch(`${inside.url}/api/status`)).status).toBe(200);
  const outside = await start({ allowedSources: ["127.1.0.0/24"] });
  await expect(fetch(`${outside.url}/api/status`)).rejects.toThrow();
});
test("a malformed Host header cannot break the MCP request", async () => {
  const { port, tokens } = await startOnPort();
  const { token } = tokens.mint("ag1");
  const body = "{}";
  const status = await new Promise<string>((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () =>
      sock.write(
        `POST /mcp HTTP/1.1\r\nHost: bad host/<>\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      ),
    );
    let data = "";
    sock.on("data", (c) => {
      data += c;
    });
    sock.on("end", () => resolve(data.split("\r\n")[0] ?? ""));
    sock.on("error", reject);
  });
  expect(status).toBe("HTTP/1.1 200 OK");
});
test("a 0.0.0.0/0 allowed range accepts the loopback caller", async () => {
  const { url } = await start({ hosts: ["127.0.0.1"], allowedSources: ["0.0.0.0/0"] });
  expect((await fetch(`${url}/api/status`)).status).toBe(200);
});
test("a body over 512 KiB is refused before MCP", async () => {
  const { url, tokens, seen } = await start();
  const { token } = tokens.mint("ag1");
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ x: "y".repeat(600 * 1024) }),
  });
  expect(r.status).toBe(413);
  expect(seen).toEqual([]);
});
test("logs redact the authorization header", async () => {
  const lines: string[] = [];
  const sink = new Writable({
    write(c, _e, cb) {
      lines.push(String(c));
      cb();
    },
  });
  // The request serializer includes headers so a missing redact path would leak the token.
  const logger = Fastify({
    logger: { level: "info", stream: sink, serializers: { req: (r) => ({ headers: r.headers }) } },
  }).log;
  const { url, tokens } = await start({ log: logger as never });
  const { token } = tokens.mint("ag1");
  await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  const out = lines.join("");
  expect(out).toContain("incoming request");
  expect(out).toContain("[Redacted]");
  expect(out).not.toContain(token);
});

/**
 * Claude Code's `subscriptions/listen` (protocol 2026-07-28) gets an SSE stream that never ends; Claude waits for its
 * first event (the acknowledgement) before it lists the tools. The listener must stream it, not buffer it.
 */
function sseHandler() {
  let cancelled!: () => void;
  const cancelledP = new Promise<void>((r) => {
    cancelled = r;
  });
  let aborted!: () => void;
  const abortedP = new Promise<void>((r) => {
    aborted = r;
  });
  const mcp = async (req: Request) => {
    req.signal.addEventListener("abort", () => aborted());
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('event: message\ndata: {"ack":true}\n\n'));
      },
      cancel() {
        cancelled();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { mcp, cancelled: cancelledP, aborted: abortedP };
}
async function openStream(url: string, token: string, signal?: AbortSignal) {
  const r = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":"listen:0","method":"subscriptions/listen"}',
    ...(signal ? { signal } : {}),
  });
  const reader = r.body?.getReader();
  const first = await reader?.read();
  return { r, reader, first: new TextDecoder().decode(first?.value) };
}

test("an SSE response is streamed: headers and the first event arrive while the stream stays open", async () => {
  const h = sseHandler();
  const { url, tokens } = await start({ mcp: h.mcp });
  const { r, reader, first } = await openStream(url, tokens.mint("ag1").token);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("text/event-stream");
  expect(first).toContain('data: {"ack":true}');
  await reader?.cancel();
});

test("a client disconnect cancels the upstream stream and aborts the handler's request", async () => {
  const h = sseHandler();
  const { url, tokens } = await start({ mcp: h.mcp });
  const ac = new AbortController();
  const { first } = await openStream(url, tokens.mint("ag1").token, ac.signal);
  expect(first).toContain("ack");
  ac.abort();
  await Promise.all([h.cancelled, h.aborted]);
});

test("close() resolves while an SSE stream is open, and the stream is cancelled", async () => {
  const h = sseHandler();
  const servers = () =>
    process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
  const before = servers();
  const tokens = new AgentTokens();
  const l = await startAgentListener({
    hosts: ["127.0.0.1"],
    port: 0,
    allowedSources: ["127.0.0.0/8"],
    version: "9.9.9",
    serverId: async () => "11111111-2222-4333-8444-555555555555",
    tokens,
    isEnded: async () => false,
    mcp: h.mcp,
    secrets: async () => ({ ok: true, secrets: [] }),
    gitCredential: async () => undefined,
    harnessHook: () => undefined,
    log,
  });
  const { reader, first } = await openStream(
    `http://127.0.0.1:${l.port}`,
    tokens.mint("ag1").token,
  );
  expect(first).toContain("ack");
  await l.close();
  await h.cancelled;
  // No listening socket left behind.
  expect(servers()).toBeLessThanOrEqual(before);
  // The client side sees the stream end (closed or errored), never a hang.
  await reader?.read().catch(() => undefined);
});

test("hop-by-hop headers of the MCP response are not copied, on JSON and SSE responses alike", async () => {
  const hop = {
    upgrade: "h2c",
    "proxy-authenticate": "Basic",
    "proxy-connection": "keep-alive",
    te: "trailers",
    trailer: "x-checksum",
    "keep-alive": "timeout=999",
    "mcp-session-id": "s1",
  };
  for (const type of ["application/json", "text/event-stream"]) {
    const { url, tokens } = await start({
      mcp: async () =>
        new Response(type === "application/json" ? "{}" : "event: message\ndata: {}\n\n", {
          status: 200,
          headers: { ...hop, "content-type": type },
        }),
    });
    const r = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.mint("ag1").token}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    await r.text();
    expect(r.headers.get("mcp-session-id"), type).toBe("s1");
    for (const k of ["upgrade", "proxy-authenticate", "proxy-connection", "te", "trailer"])
      expect(r.headers.get(k), `${type} ${k}`).toBeNull();
    expect(r.headers.get("keep-alive"), type).not.toBe("timeout=999");
  }
});

test("a required host that can't be bound fails the start", async () => {
  await expect(
    startAgentListener({
      hosts: ["127.0.0.1", "192.0.2.1"],
      port: 0,
      allowedSources: ["127.0.0.0/8"],
      version: "9.9.9",
      serverId: async () => "11111111-2222-4333-8444-555555555555",
      tokens: new AgentTokens(),
      isEnded: async () => false,
      mcp: async () => new Response("{}"),
      secrets: async () => ({ ok: true, secrets: [] }),
      gitCredential: async () => undefined,
      harnessHook: () => undefined,
      log,
    }),
  ).rejects.toThrow(/could not bind 192\.0\.2\.1/);
});
/** One request over a unix socket: its status and body. */
function overSocket(
  socketPath: string,
  o: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, method: o.method, path: o.path, headers: o.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

test("the agent listener answers on its unix socket", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bwn-agent-sock-"));
  closers.push(async () => rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "run", "agent.sock");
  // No TCP source is allowed at all: the socket has no source check, only its file mode.
  const { tokens, seen } = await start({ allowedSources: [], socketPath });
  expect(statSync(socketPath).mode & 0o777).toBe(0o600);
  expect(statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);

  const status = await overSocket(socketPath, { method: "GET", path: "/api/status" });
  expect(status.status).toBe(200);
  expect(JSON.parse(status.body)).toEqual({
    version: "9.9.9",
    serverId: "11111111-2222-4333-8444-555555555555",
  });
  // The token is checked as on TCP.
  expect((await overSocket(socketPath, { method: "POST", path: "/mcp", body: "{}" })).status).toBe(
    401,
  );
  const ok = await overSocket(socketPath, {
    method: "POST",
    path: "/mcp",
    headers: {
      authorization: `Bearer ${tokens.mint("ag1").token}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  expect(ok.status).toBe(200);
  expect(seen).toEqual(["ag1"]);
});

test("C2: every listener route is classified with its auth; a new one fails until it is", async () => {
  const { routes } = await start();
  const asGet = (m: string) => (m === "HEAD" ? "GET" : m);
  expect([...new Set(routes.map((r) => `${asGet(r.method)} ${r.url}`))].sort()).toEqual(
    LISTENER_ROUTES.map((r) => `${r.method} ${r.url}`).sort(),
  );
  // Each token route's refusal: POST /mcp is the first test above; the relay's is `browser/relay.test.ts`
  // ("an upgrade without a token gets 401"), through this listener.
  expect(LISTENER_ROUTES.filter((r) => r.auth !== "source only").map((r) => r.url)).toEqual([
    "/mcp",
    "/api/secrets",
    "/api/git-credential",
    "/api/harness-hooks",
  ]);
  expect(LISTENER_UPGRADES.map((u) => [u.path, u.auth])).toEqual([["/browser", "agent token"]]);
});

// ---------- POST /api/secrets (secret blast radius spec, the agent fetch) ----------

const GH = "synthetic-gh-0123456789";
const postSecrets = (url: string, token?: string) =>
  fetch(`${url}/api/secrets`, {
    method: "POST",
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });

test("POST /api/secrets without or with a bad token is 401, and the provider is never called", async () => {
  const asked: string[] = [];
  const { url } = await start({
    secrets: async (id) => {
      asked.push(id);
      return { ok: true, secrets: [] };
    },
  });
  for (const token of [undefined, "x"]) {
    const r = await postSecrets(url, token);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: { code: "unauthorized", message: "Unauthorized" } });
  }
  expect(asked).toEqual([]);
});

test("an ended agent's token gets 401 on /api/secrets", async () => {
  const asked: string[] = [];
  const { url, tokens } = await start({
    isEnded: async () => true,
    secrets: async (id) => {
      asked.push(id);
      return { ok: true, secrets: [{ env: "GH_TOKEN", value: GH }] };
    },
  });
  const r = await postSecrets(url, tokens.mint("ag1").token);
  expect(r.status).toBe(401);
  expect(await r.text()).not.toContain(GH);
  expect(asked).toEqual([]);
});

test("a valid token returns the provider's secrets with Cache-Control no-store", async () => {
  const asked: string[] = [];
  const { url, tokens } = await start({
    secrets: async (id) => {
      asked.push(id);
      return { ok: true, secrets: [{ env: "GH_TOKEN", value: GH }] };
    },
  });
  const r = await postSecrets(url, tokens.mint("ag1").token);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(await r.json()).toEqual({ secrets: [{ env: "GH_TOKEN", value: GH }] });
  expect(asked).toEqual(["ag1"]);
});

test("a refused fetch is 409 secret_unavailable with the provider's message", async () => {
  const message = "Secret for GH_TOKEN isn't set. Add it in Settings → Secrets.";
  const { url, tokens } = await start({ secrets: async () => ({ ok: false, message }) });
  const { token } = tokens.mint("ag1");
  const r = await postSecrets(url, token);
  expect(r.status).toBe(409);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const text = await r.text();
  expect(JSON.parse(text)).toEqual({ error: { code: "secret_unavailable", message } });
  expect(text).not.toContain(token);
});

test("an agent the provider no longer knows (archived or missing since the token check) gets 401", async () => {
  const { url, tokens } = await start({
    secrets: async () => ({ ok: false, message: SECRETS_UNAUTHORIZED }),
  });
  const r = await postSecrets(url, tokens.mint("ag1").token);
  expect(r.status).toBe(401);
  expect(await r.json()).toEqual({ error: { code: "unauthorized", message: "Unauthorized" } });
});

test("a provider failure is a generic 500 that echoes nothing", async () => {
  const { url, tokens } = await start({
    secrets: async () => {
      throw new Error(`boom ${GH}`);
    },
  });
  const r = await postSecrets(url, tokens.mint("ag1").token);
  expect(r.status).toBe(500);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(await r.text()).not.toContain(GH);
});

test("C2: the source-only routes answer the same with or without a token, and run nothing", async () => {
  const { url, seen } = await start();
  for (const r of LISTENER_ROUTES.filter((x) => x.auth === "source only")) {
    const res = await fetch(`${url}${r.url}`, { method: r.method });
    expect(res.status, `${r.method} ${r.url}`).toBe(r.url === "/mcp" ? 405 : 200);
  }
  expect(await (await fetch(`${url}/api/status`)).json()).toEqual({
    version: "9.9.9",
    serverId: "11111111-2222-4333-8444-555555555555",
  });
  expect(seen).toEqual([]);
});

// ---------- POST /api/git-credential (runners spec §10.4) ----------

const gitPost = (url: string, token: string | undefined, body: unknown) =>
  fetch(`${url}/api/git-credential`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("POST /api/git-credential without a token is 401 and the provider is never called", async () => {
  let calls = 0;
  const { url } = await start({
    gitCredential: async () => {
      calls++;
      return undefined;
    },
  });
  expect((await gitPost(url, undefined, { protocol: "https", host: "github.com" })).status).toBe(
    401,
  );
  expect((await gitPost(url, "bad-token", { protocol: "https", host: "github.com" })).status).toBe(
    401,
  );
  expect(calls).toBe(0);
});

test("a token's agent gets the credential for the host it asks about, uncached", async () => {
  const asked: unknown[] = [];
  const { url, tokens } = await start({
    gitCredential: async (id, input) => {
      asked.push([id, input]);
      return { username: "x-access-token", password: GH };
    },
  });
  const r = await gitPost(url, tokens.mint("agent-1").token, {
    protocol: "https",
    host: "github.com",
    path: "or/repo.git",
  });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(await r.json()).toEqual({ username: "x-access-token", password: GH });
  expect(asked).toEqual([
    ["agent-1", { protocol: "https", host: "github.com", path: "or/repo.git" }],
  ]);
});

test("a refusal is 404 and a malformed body is 400, neither echoing anything", async () => {
  const { url, tokens } = await start({ gitCredential: async () => undefined });
  const token = tokens.mint("agent-1").token;
  const refused = await gitPost(url, token, { protocol: "https", host: "example.com" });
  expect(refused.status).toBe(404);
  expect(JSON.stringify(await refused.json())).not.toContain("example.com");
  expect((await gitPost(url, token, "not json")).status).toBe(400);
  expect((await gitPost(url, token, { protocol: "https" })).status).toBe(400);
});

// ---------- POST /api/harness-hooks (Antigravity spec §5.1) ----------

const hookPost = (url: string, token: string | undefined, body: unknown) =>
  fetch(`${url}/api/harness-hooks`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const HOOK = {
  hookEventName: "PreToolUse",
  conversationId: "conv-1",
  rootConversationId: "conv-1",
  toolCall: { id: "call-1", name: "run_command", args: { CommandLine: "ls" } },
};

test("a valid hook reaches harnessHook for the token's agent, unknown keys dropped", async () => {
  const got: unknown[] = [];
  const { url, tokens } = await start({ harnessHook: (id, p) => got.push([id, p]) });
  tokens.mint("agent-b");
  const r = await hookPost(url, tokens.mint("agent-a").token, {
    ...HOOK,
    agentId: "agent-b",
    lastUserInput: "synthetic prompt",
  });
  expect(r.status).toBe(204);
  expect(got).toEqual([["agent-a", HOOK]]);
});

test("POST /api/harness-hooks without or with a bad token is 401 and harnessHook is never called", async () => {
  let calls = 0;
  const { url } = await start({ harnessHook: () => calls++ });
  expect((await hookPost(url, undefined, HOOK)).status).toBe(401);
  expect((await hookPost(url, "bad-token", HOOK)).status).toBe(401);
  expect(calls).toBe(0);
});

test("a body with a 600-char CommandLine, a bad event or not JSON is 400", async () => {
  let calls = 0;
  const { url, tokens } = await start({ harnessHook: () => calls++ });
  const token = tokens.mint("agent-1").token;
  const long = { ...HOOK, toolCall: { ...HOOK.toolCall, args: { CommandLine: "x".repeat(600) } } };
  expect((await hookPost(url, token, long)).status).toBe(400);
  expect((await hookPost(url, token, { ...HOOK, hookEventName: "Nope" })).status).toBe(400);
  expect((await hookPost(url, token, "not json")).status).toBe(400);
  expect(calls).toBe(0);
});

test("a body over 256 KB is refused before harnessHook", async () => {
  let calls = 0;
  const { url, tokens } = await start({ harnessHook: () => calls++ });
  const r = await hookPost(url, tokens.mint("agent-1").token, {
    ...HOOK,
    pad: "x".repeat(300 * 1024),
  });
  expect(r.status).toBe(413);
  expect(calls).toBe(0);
});

test("a hook for an agent with no running process is 204 (the runtime drops it)", async () => {
  // The wiring is `runtimes.byId(id)?.hook(p)`: no runtime or no process does nothing.
  const { url, tokens } = await start({ harnessHook: () => undefined });
  expect((await hookPost(url, tokens.mint("agent-1").token, HOOK)).status).toBe(204);
});

test("a harnessHook that throws is still 204, and the log carries the error's name only", async () => {
  const lines: string[] = [];
  const sink = new Writable({
    write(c, _e, cb) {
      lines.push(String(c));
      cb();
    },
  });
  const logger = Fastify({ logger: { level: "info", stream: sink } }).log;
  const secret = "synthetic-hook-failure-detail";
  const { url, tokens } = await start({
    log: logger as never,
    harnessHook: () => {
      throw new TypeError(`boom ${secret}`);
    },
  });
  const r = await hookPost(url, tokens.mint("agent-1").token, {
    ...HOOK,
    toolCall: { ...HOOK.toolCall, args: { CommandLine: `ls ${secret}-body` } },
  });
  expect(r.status).toBe(204);
  const failed = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "harness hook failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]?.err).toEqual({ name: "TypeError" });
  expect(lines.join("")).not.toContain(secret);
});
