import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import Fastify, { type FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { startAgentListener } from "../mcp/listener.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { BrowserManager, BrowserStartError } from "./manager.ts";
import {
  BrowserRelay,
  CLIENT_MAX_PAYLOAD,
  type RelayReason,
  relayStatus,
  UPSTREAM_MAX_PAYLOAD,
} from "./relay.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser, loopbackEndpoint } from "./testing/fake-cdp.ts";
import { fakeForwarderExec } from "./testing/fake-forwarder.ts";
import { testForwarderCert } from "./testing/forwarder-cert.ts";
import {
  folderStorage,
  profileOf,
  TEST_BROWSER_OWNER,
  thisMachineBrowser,
} from "./testing/storage.ts";

const AGENT = "0123456789abcdef-agent";
const REF = "agent-ref1";
const IMAGE = "ghcr.io/usebrownie/brownie/browser:latest";

let workdir: string;
let docker: FakeDockerClient;
let cdp: FakeCdpBrowser;
let tokens: AgentTokens;
let ended: Set<string>;
let browserOn: Set<string>;
let lines: string[];
let log: FastifyBaseLogger;
const closers: (() => Promise<void>)[] = [];

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-relay-work-")));
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
  cdp = await createFakeCdpBrowser({ tls: testForwarderCert() });
  fakeForwarderExec(docker, {
    cert: testForwarderCert(),
    onToken: (_c, token) => {
      cdp.token = token;
    },
  });
  docker.portFor = () => cdp.port;
  cdp.onBrowserClose(() => {
    const c = docker.containers.get(profileOf("ref"));
    if (c?.running) docker.exit(c.id);
  });
  tokens = new AgentTokens();
  ended = new Set();
  browserOn = new Set([AGENT]);
  lines = [];
  const sink = new Writable({
    write(c, _e, cb) {
      lines.push(String(c));
      cb();
    },
  });
  // Every request's headers are serialized: a missing redact would put the token in a line.
  log = Fastify({
    logger: { level: "trace", stream: sink, serializers: { req: (r) => ({ headers: r.headers }) } },
  }).log;
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(closers.splice(0).map((c) => c()));
  await cdp.close();
  await rm(workdir, { recursive: true, force: true });
});

function manager(over: Partial<ConstructorParameters<typeof BrowserManager>[0]> = {}) {
  return new BrowserManager({
    config: { browserImage: IMAGE, teamTimezone: "Europe/Paris" },
    uid: 1000,
    gid: 1000,
    holds: { agentAwake: () => false, takenOver: () => false, requestOpen: () => false },
    agentOf: async (id) =>
      id === AGENT
        ? {
            ref: REF,
            runnerName: "gpu-box",
            storage: folderStorage(workdir),
            browser: { enabled: true },
            runner: thisMachineBrowser(docker),
          }
        : undefined,
    secrets: { valueOf: async () => undefined },
    log,
    ...over,
  });
}

async function setup(m: BrowserManager = manager()) {
  const isEnded = vi.fn(async (id: string) => ended.has(id));
  const relay = new BrowserRelay({
    tokens,
    isEnded,
    browserOn: async (id) => browserOn.has(id),
    manager: m,
    log,
  });
  const l = await startAgentListener({
    hosts: ["127.0.0.1"],
    port: 0,
    allowedSources: ["127.0.0.0/8", "::1/128"],
    version: "9.9.9",
    serverId: async () => "11111111-2222-4333-8444-555555555555",
    tokens,
    isEnded,
    mcp: async () => new Response("{}", { status: 200 }),
    secrets: async () => ({ ok: true, secrets: [] }),
    gitCredential: async () => undefined,
    harnessHook: () => undefined,
    log,
    relay,
  });
  closers.push(async () => {
    await l.close();
    // Let a start the test left behind finish against the fake before it closes.
    await m.sleep(AGENT, "shutdown").catch(() => undefined);
  });
  const ensureAwake = vi.spyOn(m, "ensureAwake");
  return { relay, manager: m, port: l.port, isEnded, ensureAwake, closeListener: l.close };
}

type Opened = { ws: WebSocket; status?: undefined } | { ws?: undefined; status: number };

/** Opens a WebSocket on the listener: the open socket, or the HTTP status that refused it. */
function open(port: number, o: { path?: string; token?: string; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  return new Promise<Opened>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${o.path ?? "/browser"}`, {
      headers,
      perMessageDeflate: false,
      ...(o.origin ? { origin: o.origin } : {}),
    });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
      ws.terminate();
    });
    ws.once("error", (err) => reject(err));
  });
}

const closed = (ws: WebSocket) =>
  new Promise<number>((resolve) => {
    if (ws.readyState === ws.CLOSED) resolve(-1);
    else ws.once("close", (code) => resolve(code));
  });

/** One CDP round trip through the relay. */
function rpc(ws: WebSocket, id: number, method: string) {
  return new Promise<Record<string, unknown>>((resolve) => {
    const onMsg = (data: RawData) => {
      const m = JSON.parse(String(data)) as { id?: number };
      if (m.id === id) {
        ws.off("message", onMsg);
        resolve(m as Record<string, unknown>);
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ id, method }));
  });
}

/** A WebSocket server standing in for the forwarder: echoes each frame with its flag, records the upgrade. */
async function echoUpstream() {
  const seen: { authorization?: string; url?: string; extensions?: string }[] = [];
  const server = http.createServer((_q, r) => r.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req, socket, head) => {
    seen.push({
      authorization: req.headers.authorization,
      url: req.url,
      extensions: req.headers["sec-websocket-extensions"],
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port: (server.address() as AddressInfo).port, seen, wss };
}

/** A forwarder that takes the TCP connection and holds its upgrade until `release()`; counts its open sockets. */
async function heldUpstream() {
  const held: (() => void)[] = [];
  let open = 0;
  let upgrades = 0;
  const server = http.createServer((_q, r) => r.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("connection", (s) => {
    open++;
    s.once("close", () => open--);
  });
  server.on("upgrade", (req, socket, head) => {
    upgrades++;
    // Read while held, so the relay giving up is seen (the relay sends nothing before the 101).
    socket.resume();
    socket.once("end", () => socket.destroy());
    held.push(() => {
      if (!socket.destroyed) wss.handleUpgrade(req, socket, head, () => {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(async () => {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return {
    port: (server.address() as AddressInfo).port,
    get open() {
      return open;
    },
    get upgrades() {
      return upgrades;
    },
    release: () => {
      for (const h of held.splice(0)) h();
    },
  };
}

/** A raw upgrade request with the given headers: the HTTP status that answered it, or the upgraded socket. */
function rawUpgrade(port: number, headers: Record<string, string>) {
  return new Promise<{ status: number } | { socket: net.Socket }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/browser", headers });
    req.once("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.once("upgrade", (_res, socket) => resolve({ socket }));
    req.once("error", reject);
    req.end();
  });
}

const goodHandshake = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13",
};

test("a malformed handshake gets 400 before the token check or any upstream work", async () => {
  const m = manager();
  const up = await heldUpstream();
  const ensure = vi.spyOn(m, "ensureAwake").mockResolvedValue(loopbackEndpoint(up.port, "t", "/x"));
  const { port, isEnded } = await setup(m);
  const { token } = tokens.mint(AGENT);
  const authorization = `Bearer ${token}`;
  for (const bad of [
    { upgrade: "h2c" },
    { "sec-websocket-key": "short" },
    { "sec-websocket-key": "" },
    { "sec-websocket-version": "12" },
    { "sec-websocket-version": "" },
  ]) {
    const headers: Record<string, string> = { ...goodHandshake, authorization, ...bad };
    for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
    const r = await rawUpgrade(port, headers);
    expect(r).toEqual({ status: 400 });
  }
  // Version 8 is a valid handshake too.
  const v8 = rawUpgrade(port, {
    ...goodHandshake,
    authorization,
    "sec-websocket-version": "8",
  });
  await vi.waitFor(() => expect(up.upgrades).toBe(1));
  up.release();
  const ok = await v8;
  if (!("socket" in ok)) throw new Error(`refused ${ok.status}`);
  ok.socket.destroy();
  expect(isEnded).toHaveBeenCalledTimes(1);
  expect(ensure).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(up.open).toBe(0));
});

test("the client closing while the upstream connects closes the upstream at once", async () => {
  const m = manager();
  const up = await heldUpstream();
  vi.spyOn(m, "ensureAwake").mockResolvedValue(loopbackEndpoint(up.port, "t", "/x"));
  const { port } = await setup(m);
  const { token } = tokens.mint(AGENT);
  for (const [i, quit] of (["destroy", "end"] as const).entries()) {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    const headers = { ...goodHandshake, authorization: `Bearer ${token}` };
    socket.write(
      `GET /browser HTTP/1.1\r\nHost: x\r\n${Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("")}\r\n`,
    );
    await vi.waitFor(() => expect(up.upgrades).toBe(i + 1));
    expect(up.open).toBe(1);
    // The agent gives up (or half-closes) before the forwarder answers.
    socket[quit]();
    await vi.waitFor(() => expect(up.open).toBe(0), { timeout: 1000 });
    up.release();
  }
});

test("a revoke while the start is in flight refuses the upgrade; no socket stays open", async () => {
  cdp.ready = false;
  const { port } = await setup();
  const { token, generation } = tokens.mint(AGENT);
  const pending = open(port, { token });
  await vi.waitFor(() => expect(cdp.versionHits).toBeGreaterThan(0));
  const before = cdp.openSockets;
  tokens.revoke(AGENT, generation);
  cdp.ready = true;
  const r = await pending;
  r.ws?.terminate();
  expect(r.status).toBe(401);
  // The relay's upstream never stayed: only the controller's connection is open.
  await vi.waitFor(() => expect(cdp.openSockets).toBe(Math.max(before, 1)));
});

test("a sleep or drop while the upstream connects answers 504 (try again), not 502", async () => {
  const m = manager();
  const up = await heldUpstream();
  vi.spyOn(m, "ensureAwake").mockResolvedValue(loopbackEndpoint(up.port, "t", "/x"));
  const { port, relay } = await setup(m);
  const { token } = tokens.mint(AGENT);
  const pending = open(port, { token });
  await vi.waitFor(() => expect(up.upgrades).toBe(1));
  relay.closeAgent(AGENT);
  up.release();
  expect((await pending).status).toBe(504);
  await vi.waitFor(() => expect(up.open).toBe(0));
});

test("a cut ends a client that never answers the close frame within a few seconds", async () => {
  const { port, manager: m } = await setup();
  const { token } = tokens.mint(AGENT);
  const r = await rawUpgrade(port, { ...goodHandshake, authorization: `Bearer ${token}` });
  if (!("socket" in r)) throw new Error(`refused ${r.status}`);
  // Reads frames, never answers them.
  r.socket.on("data", () => {});
  const gone = new Promise<void>((resolve) => r.socket.once("close", () => resolve()));
  const t0 = Date.now();
  m.cut(AGENT);
  await gone;
  expect(Date.now() - t0).toBeLessThan(3000);
}, 10_000);

test("an upgrade without a token gets 401; a token of an ended process gets 401", async () => {
  const { port, ensureAwake } = await setup();
  expect((await open(port)).status).toBe(401);
  expect((await open(port, { token: "nope" })).status).toBe(401);
  const { token } = tokens.mint(AGENT);
  ended.add(AGENT);
  expect((await open(port, { token })).status).toBe(401);
  expect(ensureAwake).not.toHaveBeenCalled();
  expect(docker.ops()).toEqual([]);
});

test("the Browser setting off gets 403", async () => {
  const { port, ensureAwake } = await setup();
  const { token } = tokens.mint(AGENT);
  browserOn.clear();
  expect((await open(port, { token })).status).toBe(403);
  expect(ensureAwake).not.toHaveBeenCalled();
});

test("GET /browser without an upgrade and GET /json/version get 404", async () => {
  const { port } = await setup();
  const { token } = tokens.mint(AGENT);
  const headers = { authorization: `Bearer ${token}` };
  expect((await fetch(`http://127.0.0.1:${port}/browser`, { headers })).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${port}/json/version`, { headers })).status).toBe(404);
  // An upgrade anywhere but /browser is refused too.
  expect((await open(port, { token, path: "/json/version" })).status).toBe(404);
  expect((await open(port, { token, path: "/mcp" })).status).toBe(404);
  expect((await open(port, { token, path: "/browser/x" })).status).toBe(404);
  // The listener's other routes still answer.
  expect((await fetch(`http://127.0.0.1:${port}/api/status`)).status).toBe(200);
});

test("a request with an Origin header is refused 403 before the token check", async () => {
  const { port, isEnded, ensureAwake } = await setup();
  expect((await open(port, { origin: "https://evil.example" })).status).toBe(403);
  const { token } = tokens.mint(AGENT);
  expect((await open(port, { token, origin: "http://127.0.0.1" })).status).toBe(403);
  expect(isEnded).not.toHaveBeenCalled();
  expect(ensureAwake).not.toHaveBeenCalled();
});

test("a cut agent's upgrades get 423 Locked without calling ensureAwake (Review Focus 5)", async () => {
  const { port, manager: m, ensureAwake } = await setup();
  const { token } = tokens.mint(AGENT);
  m.cut(AGENT);
  // A script retrying fast: every try is refused before any upstream work.
  const statuses = await Promise.all(Array.from({ length: 20 }, () => open(port, { token })));
  expect(statuses.map((s) => s.status)).toEqual(Array(20).fill(423));
  expect(ensureAwake).not.toHaveBeenCalled();
  expect(docker.ops()).toEqual([]);
  expect(cdp.versionHits).toBe(0);
  expect(cdp.connections).toBe(0);
});

test("the relay connects through the forwarder: a CDP round trip reaches the browser", async () => {
  const { port, ensureAwake } = await setup();
  const { token } = tokens.mint(AGENT);
  const { ws } = await open(port, { token });
  if (!ws) throw new Error("refused");
  expect(ensureAwake).toHaveBeenCalledWith(AGENT, "agent");
  const r = await rpc(ws, 7, "Browser.getVersion");
  expect(r.result).toBeDefined();
  // The controller's connection plus the relay's.
  expect(cdp.connections).toBe(2);
  expect(cdp.lastExtensions).toBeUndefined();
  ws.close();
});

test("cut closes the agent's open relay sockets; restore lets the next upgrade through", async () => {
  const { port, manager: m, relay } = await setup();
  const { token } = tokens.mint(AGENT);
  const a = await open(port, { token });
  const b = await open(port, { token });
  if (!a.ws || !b.ws) throw new Error("refused");
  // Another agent's socket stays open.
  const other = "fedcba9876543210-agent";
  const { closeAgent } = relay;
  expect(typeof closeAgent).toBe("function");
  const both = Promise.all([closed(a.ws), closed(b.ws)]);
  const upstreamBefore = cdp.openSockets;
  m.cut(AGENT);
  await both;
  // The upstream sockets close with them; the controller's stays.
  await vi.waitFor(() => expect(cdp.openSockets).toBe(upstreamBefore - 2));
  expect((await open(port, { token })).status).toBe(423);
  m.restore(AGENT);
  const c = await open(port, { token });
  if (!c.ws) throw new Error("refused after restore");
  expect((await rpc(c.ws, 1, "Browser.getVersion")).result).toBeDefined();
  relay.closeAgent(other);
  expect(c.ws.readyState).toBe(c.ws.OPEN);
  c.ws.close();
});

test("a cut while the start is in flight refuses the upgrade 423 once the browser is up", async () => {
  cdp.ready = false;
  const { port, manager: m } = await setup();
  const { token } = tokens.mint(AGENT);
  const pending = open(port, { token });
  await vi.waitFor(() => expect(cdp.versionHits).toBeGreaterThan(0));
  m.cut(AGENT);
  cdp.ready = true;
  expect((await pending).status).toBe(423);
});

test("the process ending (token revoked) closes its sockets", async () => {
  const { port } = await setup();
  const { token, generation } = tokens.mint(AGENT);
  const { ws } = await open(port, { token });
  if (!ws) throw new Error("refused");
  const done = closed(ws);
  tokens.revoke(AGENT, generation);
  await done;
  expect((await open(port, { token })).status).toBe(401);
});

test("the browser going to sleep, or its controller dropping, closes the agent's sockets", async () => {
  const { port, manager: m } = await setup();
  const { token } = tokens.mint(AGENT);
  const a = await open(port, { token });
  if (!a.ws) throw new Error("refused");
  const done = closed(a.ws);
  await m.sleep(AGENT, "hibernated");
  await done;
  expect(m.state(AGENT)).toBe("sleeping");

  // Awake again for the next connection; a crash (every CDP socket dropped) closes it as well.
  const b = await open(port, { token });
  if (!b.ws) throw new Error("refused");
  const gone = closed(b.ws);
  cdp.dropConnections();
  await gone;
  // The container still runs: unreachable after the 2 s exit check.
  await vi.waitFor(() => expect(m.state(AGENT)).toBe("unreachable"), { timeout: 3000 });
});

test("text and binary frames pass through with their flag, with the forwarder token upstream", async () => {
  const m = manager();
  const up = await echoUpstream();
  vi.spyOn(m, "ensureAwake").mockResolvedValue(
    loopbackEndpoint(up.port, "forwarder-token-xyz", "/devtools/browser/abc"),
  );
  const { port } = await setup(m);
  const { token } = tokens.mint(AGENT);
  const { ws } = await open(port, { token });
  if (!ws) throw new Error("refused");
  expect(up.seen).toEqual([
    {
      authorization: "Bearer forwarder-token-xyz",
      url: "/devtools/browser/abc",
      extensions: undefined,
    },
  ]);
  const got: { data: string; isBinary: boolean }[] = [];
  const two = new Promise<void>((resolve) => {
    ws.on("message", (data, isBinary) => {
      got.push({ data: String(data), isBinary });
      if (got.length === 2) resolve();
    });
  });
  ws.send('{"id":1}');
  ws.send(Buffer.from("bin"), { binary: true });
  await two;
  expect(got).toEqual([
    { data: '{"id":1}', isBinary: false },
    { data: "bin", isBinary: true },
  ]);
  // The upstream closing closes the agent's socket.
  const done = closed(ws);
  for (const c of up.wss.clients) c.close(1000);
  await done;
});

test("an upstream that refuses the connection answers 502 and nothing is left open", async () => {
  const m = manager();
  vi.spyOn(m, "ensureAwake").mockResolvedValue(loopbackEndpoint(cdp.port, "wrong", "/x"));
  const { port } = await setup(m);
  const { token } = tokens.mint(AGENT);
  expect((await open(port, { token })).status).toBe(502);
});

test("a start slower than 4 s, or waiting for an image pull, answers 504", async () => {
  cdp.ready = false;
  const m = manager({ startBoundMs: 100 });
  const { port } = await setup(m);
  const { token } = tokens.mint(AGENT);
  expect((await open(port, { token })).status).toBe(504);

  // The image missing: the pull outlasts the bound.
  const m2 = manager({ startBoundMs: 100 });
  docker.images.clear();
  let release!: () => void;
  docker.pullGate = new Promise<void>((r) => {
    release = r;
  });
  const s2 = await setup(m2);
  expect((await open(s2.port, { token })).status).toBe(504);
  expect(m2.state(AGENT)).toBe("starting");
  release();
  cdp.ready = true;
});

test("a real 4 s bound: the agent's start is cut off at 4 s and answers 504", async () => {
  cdp.ready = false;
  const { port } = await setup();
  const { token } = tokens.mint(AGENT);
  const t0 = Date.now();
  expect((await open(port, { token })).status).toBe(504);
  const took = Date.now() - t0;
  expect(took).toBeGreaterThanOrEqual(3900);
  expect(took).toBeLessThan(6000);
}, 10_000);

test("a failed start, an unsupported setup and a proxy secret with a bad value answer 502", async () => {
  // Unsupported, for real: Brownie running as root, its Host browser asked.
  const root = await setup(
    manager({
      agentOf: async (id) =>
        id === AGENT
          ? {
              ref: REF,
              runnerName: "gpu-box",
              storage: folderStorage(workdir),
              browser: { enabled: true },
              runner: thisMachineBrowser(docker, TEST_BROWSER_OWNER, 0),
            }
          : undefined,
    }),
  );
  const { token } = tokens.mint(AGENT);
  expect((await open(root.port, { token })).status).toBe(502);

  for (const err of [
    new BrowserStartError("start_failed"),
    new BrowserStartError("foreign_container"),
    // A bad proxy secret value fails the start (the real path: the test below).
    new BrowserStartError("start_failed", "proxy_password_refused"),
    new Error("docker said no"),
  ]) {
    const m = manager();
    vi.spyOn(m, "ensureAwake").mockRejectedValue(err);
    const s = await setup(m);
    expect((await open(s.port, { token })).status).toBe(502);
  }
});

test("a secret rotated to a value with @ after saving: the next start fails with relay 502 and the problem reported, and the value is in no log line", async () => {
  const problems: string[] = [];
  const m = manager({
    agentOf: async (id) =>
      id === AGENT
        ? {
            ref: REF,
            runnerName: "gpu-box",
            storage: folderStorage(workdir),
            browser: {
              enabled: true,
              proxy: { scheme: "socks5", host: "p.example.com", port: 1080, password: "pw-key" },
            },
            runner: thisMachineBrowser(docker),
          }
        : undefined,
    secrets: { valueOf: async (k) => (k === "pw-key" ? "rotated@bad" : undefined) },
    onStartProblem: (_id, problem) => void problems.push(problem),
  });
  const s = await setup(m);
  const { token } = tokens.mint(AGENT);
  expect((await open(s.port, { token })).status).toBe(502);
  expect(problems).toEqual(["proxy_password_refused"]);
  expect(docker.containers.size).toBe(0);
  expect(lines.join("")).not.toContain("rotated@bad");
});

test("every status comes from relayStatus, one code per meaning (spec §6.4)", () => {
  const table: Record<RelayReason, number> = {
    bad_request: 400,
    not_found: 404,
    origin: 403,
    unauthorized: 401,
    setting_off: 403,
    cut: 423,
    starting: 504,
    start_failed: 502,
  };
  for (const [reason, code] of Object.entries(table))
    expect(relayStatus(reason as RelayReason).code).toBe(code);
  expect(relayStatus("cut").text).toBe("Locked");
  expect(relayStatus("starting").text).toBe("Gateway Timeout");
  expect(relayStatus("start_failed").text).toBe("Bad Gateway");
  expect(relayStatus("setting_off").body).toBe("Turn on the Browser setting first");
  expect(CLIENT_MAX_PAYLOAD).toBe(16 * 1024 * 1024);
  expect(UPSTREAM_MAX_PAYLOAD).toBe(256 * 1024 * 1024);
});

test("closing the listener closes the relay's sockets and resolves", async () => {
  const { port, closeListener } = await setup();
  const { token } = tokens.mint(AGENT);
  const { ws } = await open(port, { token });
  if (!ws) throw new Error("refused");
  const done = closed(ws);
  await closeListener();
  await done;
});

test("no log line contains the token, the forwarder token or a message body", async () => {
  const { port, manager: m } = await setup();
  const { token } = tokens.mint(AGENT);
  const { ws } = await open(port, { token });
  if (!ws) throw new Error("refused");
  ws.send(JSON.stringify({ id: 99, method: "Browser.getVersion", params: { secret: "body-xyz" } }));
  await rpc(ws, 100, "Browser.getVersion");
  m.cut(AGENT);
  await closed(ws);
  await open(port, { token });
  m.restore(AGENT);
  await open(port, { token: `${token}x` });
  const forwarder = cdp.token;
  const out = lines.join("");
  expect(out.length).toBeGreaterThan(0);
  expect(out).not.toContain(token);
  expect(out).not.toContain(forwarder);
  expect(out).not.toContain("body-xyz");
});
