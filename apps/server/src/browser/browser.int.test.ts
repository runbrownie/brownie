import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { type BrowserConfig, droppedShortcut, type ViewportServerMessage } from "@brownie/shared";
import Docker from "dockerode";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { startAgentListener } from "../mcp/listener.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { ThisMachineConnection } from "../runners/connection/this-machine.ts";
import { dockerodeClient } from "../runtime/docker/client.ts";
import { CdpClient } from "./cdp-client.ts";
import { type BrowserController, FETCH_PATTERNS } from "./controller.ts";
import { keyEvents } from "./input.ts";
import { type BrowserEndpoint, BrowserManager } from "./manager.ts";
import { PageRead } from "./page-read.ts";
import { BrowserRelay } from "./relay.ts";
import { hostRunnerBrowser } from "./runner-browser.ts";
import { LABEL_BROWSER_OF } from "./spec.ts";
import { folderStorage, TEST_BROWSER_OWNER } from "./testing/storage.ts";
import {
  DOWNLOAD_BODY,
  DOWNLOAD_NAME,
  startTestPages,
  type TestPages,
} from "./testing/test-pages.ts";
import { BrowserViews } from "./view.ts";

/**
 * The real-browser smoke tests (spec §16 items 1, 2, 3 and 5, and §5.1's measurements): the real browser image, the real BrowserManager on the
 * local Docker, the real relay on an agent listener, and stock agent-browser (on PATH, or AGENT_BROWSER_BIN) driving
 * it through AGENT_BROWSER_CDP and AGENT_BROWSER_CDP_HEADERS as an agent does. Each test has its own agent, so its
 * own container (`<prefix>-*-profile`, named for its profile volume as the manager names it), profile and drive folder,
 * as this machine's Host runs it (today's container: its port published on 127.0.0.1). No boot reconcile runs here: the
 * Docker host may carry another server's containers, and every lookup and removal is scoped to this file's agents.
 * Gated: `BROWNIE_BROWSER_TESTS=1`, with `BROWNIE_BROWSER_IMAGE` naming a built browser image. Every agent ref, volume, proxy
 * container and network it creates starts with `<BROWNIE_CONTAINER_PREFIX>-` (default `bwn-int`), and `afterAll` removes
 * whatever is left by that prefix.
 */

const enabled = process.env.BROWNIE_BROWSER_TESTS === "1";
const suite = enabled ? describe : describe.skip;

const IMAGE = process.env.BROWNIE_BROWSER_IMAGE ?? "brownie-chromium:test";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? "agent-browser";
/** One agent-browser command; the first one also starts the browser (and a slow start answers 504). */
const COMMAND_MS = 60_000;
const TEST_MS = 180_000;

const dk = new Docker();
const docker = dockerodeClient();
/** This machine's Host browsers' network, named for the test. */
const BROWSERS_NET = `${PREFIX}-host-browsers`;
/** An agent's browser container, named for its profile volume. */
const containerName = (ref: string) => `${ref}-profile`;
const log = Fastify({ logger: { level: process.env.BROWSER_TEST_LOG ?? "silent" } }).log;

type Agent = {
  id: string;
  ref: string;
  workdir: string;
  /** agent-browser's HOME and socket dir. */
  abHome: string;
  token: string;
  /** The agent's Browser setting proxy (spec §10); none by default. */
  proxy?: BrowserConfig["proxy"];
};

let home: string;
let pages: TestPages;
let manager: BrowserManager;
let tokens: AgentTokens;
let relay: BrowserRelay;
let listener: { port: number; close(): Promise<void> };
let networkCreated = false;
const agents = new Map<string, Agent>();
/** The secrets the manager reads (the proxy password), by key. */
const secretValues = new Map<string, string>();

/** The probe container's image: busybox's wget and nc, on the agent's network. */
const PROBE_IMAGE = "public.ecr.aws/docker/library/alpine:3.20";

/**
 * The test SOCKS5 proxy's image: microsocks built from a pinned source tag (no binary is committed), removed after.
 * v1.0.5: v1.0.4 segfaults (exit 139) on Chromium's first connections through tinyproxy.
 * Its own network, its port published on the browser network's gateway, as a user's proxy outside that network is.
 */
const SOCKS_IMAGE = `${PREFIX}-microsocks:local`;
const SOCKS_DOCKERFILE = `FROM public.ecr.aws/docker/library/alpine:3.20 AS build
RUN apk add --no-cache build-base
ADD https://github.com/rofl0r/microsocks/archive/refs/tags/v1.0.5.tar.gz /src.tar.gz
RUN tar xzf /src.tar.gz && make -C microsocks-1.0.5 && cp microsocks-1.0.5/microsocks /usr/local/bin/
FROM public.ecr.aws/docker/library/alpine:3.20
COPY --from=build /usr/local/bin/microsocks /usr/local/bin/microsocks
ENTRYPOINT ["microsocks"]
`;
let socksImageBuilt = false;

/** The browser network's gateway: the host address a page in the browser container reaches. */
async function browserGateway(): Promise<string> {
  const net = await dk.getNetwork(BROWSERS_NET).inspect();
  const gateway = (net.IPAM?.Config ?? [])
    .map((c: { Gateway?: string }) => c.Gateway)
    .find(Boolean);
  if (!gateway) throw new Error(`${BROWSERS_NET} has no gateway`);
  return gateway;
}

/** Only this file's containers: labelled with one of its agents' ids. */
async function containersOf(agentId: string) {
  return dk.listContainers({
    all: true,
    filters: { label: [`${LABEL_BROWSER_OF}=${agentId}`] },
  });
}

suite("the built-in browser with a real Chromium and stock agent-browser", () => {
  beforeAll(async () => {
    home = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-int-run-")));
    networkCreated = !(await dk.listNetworks({ filters: { name: [BROWSERS_NET] } })).some(
      (n) => n.Name === BROWSERS_NET,
    );
    await docker.ensureNetwork(BROWSERS_NET, { iccOff: true });
    pages = await startTestPages(await browserGateway());

    tokens = new AgentTokens();
    const runner = hostRunnerBrowser({
      connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
      network: async () => BROWSERS_NET,
      identity: async () => TEST_BROWSER_OWNER,
      serverUid: process.getuid?.() ?? 1000,
    });
    manager = new BrowserManager({
      config: { browserImage: IMAGE, teamTimezone: "UTC" },
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
      // Nothing holds a browser up here: a test sleeps it when it wants to.
      holds: { agentAwake: () => false, takenOver: () => false, requestOpen: () => false },
      agentOf: async (id) => {
        const a = agents.get(id);
        return (
          a && {
            ref: a.ref,
            runnerName: "gpu-box",
            storage: folderStorage(a.workdir, containerName(a.ref)),
            browser: { enabled: true, ...(a.proxy ? { proxy: a.proxy } : {}) },
            runner,
          }
        );
      },
      secrets: { valueOf: async (key) => secretValues.get(key) },
      log,
    });
    relay = new BrowserRelay({
      tokens,
      isEnded: async () => false,
      browserOn: async (id) => agents.has(id),
      manager,
      log,
    });
    listener = await startAgentListener({
      hosts: ["127.0.0.1"],
      port: 0,
      allowedSources: ["127.0.0.0/8", "::1/128"],
      version: "0.0.0-test",
      serverId: async () => "11111111-2222-4333-8444-555555555555",
      tokens,
      isEnded: async () => false,
      mcp: async () => new Response("{}", { status: 200 }),
      secrets: async () => ({ ok: true, secrets: [] }),
      gitCredential: async () => undefined,
      harnessHook: () => undefined,
      log,
      relay,
    });
  });

  afterEach(async () => {
    for (const a of agents.values()) await dropAgent(a);
    agents.clear();
  });

  afterAll(async () => {
    await listener?.close();
    await pages?.close();
    await sweepByPrefix();
    if (networkCreated) {
      const net = dk.getNetwork(BROWSERS_NET);
      // The sweep above removes every network of the test prefix, this one included.
      const found = await net.inspect().catch(() => undefined);
      if (found && Object.keys(found.Containers ?? {}).length === 0) await net.remove();
    }
    if (home) await rm(home, { recursive: true, force: true });
    if (socksImageBuilt) await dk.getImage(SOCKS_IMAGE).remove({ force: true });
  });

  /** Whatever a failed test left, by the test prefix: browsers, proxies, their networks and the profile volumes. */
  async function sweepByPrefix() {
    const containerPrefixes = [`${PREFIX}-`];
    for (const c of await dk.listContainers({ all: true })) {
      const names = c.Names.map((n) => n.replace(/^\//, ""));
      if (names.some((n) => containerPrefixes.some((p) => n.startsWith(p))))
        await dk
          .getContainer(c.Id)
          .remove({ force: true })
          .catch(() => undefined);
    }
    for (const n of await dk.listNetworks())
      if (n.Name.startsWith(`${PREFIX}-`))
        await dk
          .getNetwork(n.Id)
          .remove()
          .catch(() => undefined);
    for (const v of (await dk.listVolumes()).Volumes ?? [])
      if (v.Name.startsWith(`${PREFIX}-`))
        await dk
          .getVolume(v.Name)
          .remove({ force: true })
          .catch(() => undefined);
  }

  async function newAgent(o: { proxy?: BrowserConfig["proxy"] } = {}): Promise<Agent> {
    const ref = `${PREFIX}-${randomBytes(4).toString("hex")}`;
    const id = `${ref}-agent`;
    const workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-int-work-")));
    const abHome = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-int-ab-")));
    const a: Agent = {
      id,
      ref,
      workdir,
      abHome,
      token: tokens.mint(id).token,
      ...(o.proxy ? { proxy: o.proxy } : {}),
    };
    agents.set(id, a);
    return a;
  }

  /** The agent's daemon, its browser container (closed and removed) and its folders. */
  async function dropAgent(a: Agent) {
    try {
      const pid = Number(readFileSync(path.join(a.abHome, "sockets", `${a.ref}.pid`), "utf8"));
      if (pid > 0) process.kill(pid);
    } catch {
      // No daemon was started.
    }
    await manager.remove(a.id, "ended").catch(() => undefined);
    for (const c of await containersOf(a.id))
      await dk
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => undefined);
    await dk
      .getVolume(`${a.ref}-profile`)
      .remove({ force: true })
      .catch(() => undefined);
    await rm(a.workdir, { recursive: true, force: true });
    await rm(a.abHome, { recursive: true, force: true });
  }

  type Run = { code: number; out: string };

  /** One agent-browser command, run as the agent runs it: the relay URL and its token in the environment. */
  function ab(a: Agent, ...args: string[]): Promise<Run> {
    return new Promise((resolve) => {
      execFile(
        AGENT_BROWSER,
        args,
        {
          cwd: a.workdir,
          timeout: COMMAND_MS,
          env: {
            ...process.env,
            HOME: a.abHome,
            AGENT_BROWSER_SOCKET_DIR: path.join(a.abHome, "sockets"),
            AGENT_BROWSER_SESSION: a.ref,
            AGENT_BROWSER_NO_VERSION_CHECK: "1",
            AGENT_BROWSER_CDP: `ws://127.0.0.1:${listener.port}/browser`,
            AGENT_BROWSER_CDP_HEADERS: JSON.stringify({ Authorization: `Bearer ${a.token}` }),
          },
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          resolve({ code, out: `${stdout}${stderr}`.trim() });
        },
      );
    });
  }

  /** As the instructions tell an agent: a 504 means the browser is still starting, so try again. */
  async function abStarting(a: Agent, ...args: string[]): Promise<Run> {
    for (let i = 0; ; i++) {
      const r = await ab(a, ...args);
      if (r.code === 0 || !r.out.includes("504") || i === 5) return r;
    }
  }

  async function ok(a: Agent, ...args: string[]): Promise<string> {
    const r = await abStarting(a, ...args);
    expect(r, `agent-browser ${args.join(" ")}`).toMatchObject({ code: 0 });
    return r.out;
  }

  /** The browser's page targets, read through the forwarder. */
  async function pageUrls(e: BrowserEndpoint): Promise<string[]> {
    const socket = await e.connect();
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            host: e.host,
            port: e.port,
            path: "/json/list",
            headers: { authorization: `Bearer ${e.token}`, connection: "close" },
            createConnection: () => socket as never,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end();
      });
      const list = JSON.parse(body) as { type: string; url: string }[];
      return list.filter((t) => t.type === "page").map((t) => t.url);
    } finally {
      socket.destroy();
    }
  }

  async function until<T>(
    read: () => Promise<T>,
    done: (v: T) => boolean,
    ms = 15_000,
  ): Promise<T> {
    const started = Date.now();
    for (;;) {
      const v = await read().catch(() => undefined as T);
      if (v !== undefined && done(v)) return v;
      if (Date.now() - started > ms) return v;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function running(a: Agent): Promise<boolean> {
    const c = await dk.getContainer(containerName(a.ref)).inspect();
    return c.State.Running;
  }

  const cookieSeenOn = (p: string) => pages.seen.filter((s) => s.path === p).map((s) => s.cookie);

  /** In-container loopback port that proxies to the test pages (test-only; the image's nginx). */
  const SECURE_PORT = 9480;

  /**
   * UA client hints (headers and `navigator.userAgentData`) exist on secure origins only, and the test pages are plain
   * http on the gateway. So a second nginx in the agent's (awake) browser container serves them on its loopback, a
   * potentially trustworthy origin, passing every request header through. Returns that origin.
   */
  async function secureOrigin(a: Agent): Promise<string> {
    const conf = [
      "pid /tmp/pages-nginx.pid;",
      "error_log /tmp/pages-nginx-error.log warn;",
      "worker_processes 1;",
      "events { worker_connections 64; }",
      "http { access_log off;",
      " client_body_temp_path /tmp/pn-body; proxy_temp_path /tmp/pn-proxy; fastcgi_temp_path /tmp/pn-fastcgi;",
      " uwsgi_temp_path /tmp/pn-uwsgi; scgi_temp_path /tmp/pn-scgi;",
      ` server { listen 127.0.0.1:${SECURE_PORT}; location / { proxy_pass ${pages.base}; proxy_http_version 1.1; } } }`,
    ].join("\n");
    const exec = await dk.getContainer(containerName(a.ref)).exec({
      Cmd: [
        "sh",
        "-c",
        'printf "%s\\n" "$1" > /tmp/pages-nginx.conf && nginx -c /tmp/pages-nginx.conf',
        "sh",
        conf,
      ],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({});
    let out = "";
    stream.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    await new Promise<void>((resolve) => stream.on("end", () => resolve()));
    const { ExitCode } = await exec.inspect();
    expect(ExitCode, out).toBe(0);
    return `http://127.0.0.1:${SECURE_PORT}`;
  }

  /** The first request served for `path` (with `from=<from>` in its query, if given), waiting for it. */
  async function seenFor(p: string, from?: string) {
    return until(
      async () =>
        pages.seen.find(
          (s) =>
            s.path === p &&
            (from === undefined || new URLSearchParams(s.search).get("from") === from),
        ),
      (s) => s !== undefined,
    );
  }

  /** What the page `/brands/<name>`'s JavaScript reported for `navigator.userAgentData.brands`. */
  async function jsBrandsOf(name: string): Promise<unknown> {
    const s = await seenFor("/js-brands", name);
    const b = s ? new URLSearchParams(s.search).get("b") : null;
    return b === null ? undefined : JSON.parse(b);
  }

  /**
   * Document, subresource and JavaScript of `/brands/<name>` all name "Google Chrome" (§5.1). `full`: the origin
   * already asked for the full version list (Accept-CH on an earlier page), so the document carries it too.
   */
  async function expectChromeEverywhere(name: string, full = true) {
    const doc = await seenFor(`/brands/${name}`);
    expect(doc?.secChUa, `${name}: document sec-ch-ua`).toContain('"Google Chrome"');
    if (full)
      expect(doc?.secChUaFull, `${name}: document sec-ch-ua-full-version-list`).toContain(
        '"Google Chrome"',
      );
    const sub = await seenFor("/headers.js", name);
    expect(sub?.search, `${name}: subresource`).toContain("sub=1");
    expect(sub?.secChUa, `${name}: subresource sec-ch-ua`).toContain('"Google Chrome"');
    expect(await jsBrandsOf(name), `${name}: navigator.userAgentData`).toEqual(
      expect.arrayContaining(["Google Chrome", "Chromium"]),
    );
  }

  test(
    "tab new <url> and a click-opened popup send the Chrome brand list in the request header and in JavaScript",
    async () => {
      const a = await newAgent();
      await ok(a, "open", `${pages.base}/page/start`);
      const origin = await secureOrigin(a);
      // The origin's first page: its Accept-CH asks for the full version list from here on.
      await ok(a, "open", `${origin}/brands/first`);
      await expectChromeEverywhere("first", false);

      await ok(a, "open", `${origin}/cookie/brands`);

      // A new target opened with a URL: its first document request leaves before the target's override (F2).
      await ok(a, "tab", "new", `${origin}/brands/tabnew`);
      await expectChromeEverywhere("tabnew");
      // The rewritten request kept what the network stack adds after the pause: the cookie.
      expect((await seenFor("/brands/tabnew"))?.cookie).toBe("kept=brands");

      // Click-opened popups, with and without an opener (F1: no committed document when attached).
      await ok(a, "open", `${origin}/opener`);
      await ok(a, "click", "#pop");
      await expectChromeEverywhere("popup");
      // The rewritten popup document kept the Referer the click gave it.
      expect((await seenFor("/brands/popup"))?.referer).toBe(`${origin}/opener`);
      // The click may have moved agent-browser to the popup: back to an opener first.
      await ok(a, "open", `${origin}/opener`);
      await ok(a, "click", "#pop2");
      await expectChromeEverywhere("popup-noopener");

      console.log(
        `[§5.1 brands] ${JSON.stringify(
          pages.seen
            .filter((s) => s.path.startsWith("/brands/") || s.path === "/headers.js")
            .map((s) => ({ path: s.path, search: s.search, secChUa: s.secChUa })),
        )}`,
      );
    },
    TEST_MS,
  );

  test(
    "the document rewrite's cost: 50 navigations with and without it (median Page.loadEventFired)",
    async () => {
      const a = await newAgent();
      const e = await manager.ensureAwake(a.id, "takeover");
      const origin = await secureOrigin(a);
      const controller = manager.controller(a.id);
      expect(controller).toBeDefined();
      const ctl = controller as NonNullable<typeof controller>;

      // Our own connection drives one tab (Page.* only; never Runtime.enable).
      const own = await CdpClient.connect(e);
      try {
        const { targetId } = await own.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        });
        const { sessionId } = await own.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId,
          flatten: true,
        });
        await own.send("Page.enable", undefined, sessionId);
        let n = 0;
        const navigate = async (): Promise<number> => {
          const loaded = new Promise<void>((resolve) => {
            const off = own.on("Page.loadEventFired", (_p, s) => {
              if (s !== sessionId) return;
              off();
              resolve();
            });
          });
          const t0 = performance.now();
          await own.send("Page.navigate", { url: `${origin}/page/cost?i=${n++}` }, sessionId);
          await loaded;
          return performance.now() - t0;
        };
        for (let i = 0; i < 5; i++) await navigate(); // warm up (with the rewrite on)

        // Alternating, so drift on a busy host lands on both sides alike.
        const withRewrite: number[] = [];
        const without: number[] = [];
        for (let i = 0; i < 50; i++) {
          withRewrite.push(await navigate());
          await ctl.cdp.send("Fetch.disable");
          without.push(await navigate());
          await ctl.cdp.send("Fetch.enable", { patterns: FETCH_PATTERNS });
        }
        const median = (xs: number[]) => {
          const s = [...xs].sort((x, y) => x - y);
          return ((s[(s.length - 1) >> 1] ?? 0) + (s[s.length >> 1] ?? 0)) / 2;
        };
        const p90 = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.ceil(xs.length * 0.9) - 1];
        const mw = median(withRewrite);
        const mo = median(without);
        console.log(
          `[§5.1 cost] 50 navigations each: median with ${mw.toFixed(2)} ms, without ${mo.toFixed(2)} ms, delta ${(mw - mo).toFixed(2)} ms; p90 with ${p90(withRewrite)?.toFixed(2)} ms, without ${p90(without)?.toFixed(2)} ms`,
        );
        expect(withRewrite).toHaveLength(50);

        // Observational (F2): with the rewrite off, what a tab opened with a URL sends first. Not asserted.
        await ctl.cdp.send("Fetch.disable");
        await ok(a, "tab", "new", `${origin}/brands/no-rewrite`);
        const doc = await seenFor("/brands/no-rewrite");
        console.log(`[§5.1 F2 without the rewrite] tab new document sec-ch-ua: ${doc?.secChUa}`);
      } finally {
        own.close();
      }
    },
    TEST_MS,
  );

  test(
    "stock agent-browser connects through the relay and opens the test page",
    async () => {
      const a = await newAgent();
      await ok(a, "open", `${pages.base}/page/hello`);
      expect(await ok(a, "get", "title")).toBe("hello");
      expect(pages.seen.some((s) => s.path === "/page/hello")).toBe(true);
      // The relay's connection started the browser: awake, with Brownie's controller attached.
      expect(manager.state(a.id)).toBe("awake");
      expect(await running(a)).toBe(true);
    },
    TEST_MS,
  );

  test(
    "a cut makes agent-browser fail with 423 Locked, and after restore its next command works",
    async () => {
      const a = await newAgent();
      await ok(a, "open", `${pages.base}/page/before`);

      manager.cut(a.id);
      const cut = await ab(a, "open", `${pages.base}/page/during`);
      expect(cut.code).not.toBe(0);
      expect(cut.out).toContain("423 Locked");
      expect(pages.seen.some((s) => s.path === "/page/during")).toBe(false);

      manager.restore(a.id);
      await ok(a, "open", `${pages.base}/page/after`);
      expect(await ok(a, "get", "title")).toBe("after");
    },
    TEST_MS,
  );

  test(
    "sleep → wake keeps a cookie set just before Browser.close, and restores both open tabs",
    async () => {
      const a = await newAgent();
      await ok(a, "open", `${pages.base}/cookie/graceful`);
      await ok(a, "tab", "new", `${pages.base}/page/second`);

      // The graceful close (Browser.close) right after the cookie: Chromium flushes it on the way out.
      expect(await manager.sleep(a.id, "hibernated")).toBe(true);
      expect(manager.state(a.id)).toBe("sleeping");
      expect(await running(a)).toBe(false);

      const e = await manager.ensureAwake(a.id, "takeover");
      const urls = await until(
        () => pageUrls(e),
        (u) =>
          u.includes(`${pages.base}/cookie/graceful`) && u.includes(`${pages.base}/page/second`),
      );
      expect(urls).toEqual(
        expect.arrayContaining([`${pages.base}/cookie/graceful`, `${pages.base}/page/second`]),
      );

      // agent-browser reconnects through the relay after the sleep closed its connection.
      await ok(a, "open", `${pages.base}/page/check-graceful`);
      expect(cookieSeenOn("/page/check-graceful")).toEqual(["kept=graceful"]);
    },
    TEST_MS,
  );

  test(
    "after a docker stop the next wake starts a working browser; tabs and cookie are not restored (spec §5.5)",
    async () => {
      const a = await newAgent();
      await ok(a, "open", `${pages.base}/cookie/stopped`);
      await ok(a, "tab", "new", `${pages.base}/page/second`);

      // A forced stop (SIGTERM), not Browser.close: the case the graceful close exists to avoid.
      const container = dk.getContainer(containerName(a.ref));
      await container.stop({ t: 10 });
      const exitCode = (await container.inspect()).State.ExitCode;
      // The controller's connection drops with the browser, and the container has exited: sleeping (spec §4.1).
      expect(
        await until(
          async () => manager.state(a.id),
          (s) => s === "sleeping",
        ),
      ).toBe("sleeping");

      const e = await manager.ensureAwake(a.id, "takeover");
      const urls = await until(
        () => pageUrls(e),
        (u) => u.length > 0,
      );
      expect(urls.length).toBeGreaterThan(0);
      // agent-browser reconnects through the relay and drives the restarted browser.
      await ok(a, "open", `${pages.base}/page/check-stopped`);
      expect(await ok(a, "get", "title")).toBe("check-stopped");
      // Observational (T8, spec §5.5): on the measured setup nothing was restored (one new-tab page, cookie gone).
      // Not asserted, so a Chromium that restores more does not fail the test; the log line records what happened.
      console.log(
        `[T8 docker stop] exit code ${exitCode}; tabs after wake: ${JSON.stringify(urls)}; cookie sent after wake: ${JSON.stringify(cookieSeenOn("/page/check-stopped"))}`,
      );
    },
    TEST_MS,
  );

  test(
    "upload <workspace path> fills a file input; a download lands in downloads/",
    async () => {
      const a = await newAgent();
      const file = path.join(a.workdir, "notes.txt");
      await writeFile(file, "hello upload");

      await ok(a, "open", `${pages.base}/upload`);
      await ok(a, "upload", "#file", file);
      expect(await ok(a, "get", "text", "#picked")).toBe("notes.txt 12");

      await ok(a, "open", `${pages.base}/download-page`);
      await ok(a, "click", "#dl");
      const saved = path.join(a.workdir, "downloads", DOWNLOAD_NAME);
      const body = await until(
        () => readFile(saved, "utf8"),
        (b) => b === DOWNLOAD_BODY,
      );
      expect(body).toBe(DOWNLOAD_BODY);
    },
    TEST_MS,
  );
  /** Runs `docker` with these arguments; rejects with its output on failure. */
  function dockerCli(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) =>
      execFile("docker", args, { timeout: 300_000 }, (err, stdout, stderr) =>
        err ? reject(new Error(`docker ${args[0]}: ${stderr || err.message}`)) : resolve(stdout),
      ),
    );
  }

  type Socks = { ip: string; port: number; close(): Promise<void> };

  /**
   * A SOCKS5 proxy with a username and password (microsocks) in a `<prefix>-socks-*` container on its own `<prefix>-socksnet-*`
   * network, published on the browser network's gateway. `hosts` are `name:ip` entries only its resolver knows.
   */
  async function startSocks(o: {
    user: string;
    password: string;
    hosts: string[];
  }): Promise<Socks> {
    if (!socksImageBuilt) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "browser-int-socks-"));
      try {
        await writeFile(path.join(dir, "Dockerfile"), SOCKS_DOCKERFILE);
        await dockerCli("build", "-q", "-t", SOCKS_IMAGE, dir);
        socksImageBuilt = true;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const tag = randomBytes(4).toString("hex");
    const netName = `${PREFIX}-socksnet-${tag}`;
    const net = await dk.createNetwork({ Name: netName, Driver: "bridge" });
    const gateway = await browserGateway();
    let container: Docker.Container | undefined;
    try {
      container = await dk.createContainer({
        name: `${PREFIX}-socks-${tag}`,
        Image: SOCKS_IMAGE,
        Cmd: ["-i", "0.0.0.0", "-p", "1080", "-u", o.user, "-P", o.password],
        ExposedPorts: { "1080/tcp": {} },
        HostConfig: {
          NetworkMode: netName,
          PortBindings: { "1080/tcp": [{ HostIp: gateway, HostPort: "" }] },
          ExtraHosts: o.hosts,
        },
      });
      await container.start();
      const info = await container.inspect();
      const port = Number(info.NetworkSettings.Ports["1080/tcp"]?.[0]?.HostPort);
      const ip = info.NetworkSettings.Networks[netName]?.IPAddress;
      if (!port || !ip) throw new Error("the SOCKS proxy has no published port or address");
      const c = container;
      return {
        ip,
        port,
        close: async () => {
          await c.remove({ force: true }).catch(() => undefined);
          await net.remove().catch(() => undefined);
        },
      };
    } catch (err) {
      await container?.remove({ force: true }).catch(() => undefined);
      await net.remove().catch(() => undefined);
      throw err;
    }
  }

  /**
   * A browser container as a Docker agent's other containers see it: joined to a plain network of its own (the agent's `brn`
   * bridge, with inter-container traffic on), and its address there. `probe` runs a busybox shell script in a container on
   * that network and returns its output. The network, the probe and the join go away in `close`.
   */
  async function onAgentNetwork(a: Agent) {
    const tag = randomBytes(4).toString("hex");
    const netName = `${PREFIX}-agentnet-${tag}`;
    const net = await dk.createNetwork({ Name: netName, Driver: "bridge" });
    try {
      await net.connect({ Container: containerName(a.ref) });
      const ip = (await dk.getContainer(containerName(a.ref)).inspect()).NetworkSettings.Networks[
        netName
      ]?.IPAddress;
      if (!ip) throw new Error("the browser container has no address on the agent's network");
      await dockerCli("pull", "-q", PROBE_IMAGE);
      return {
        ip,
        /** `tls` runs it in the browser image (it has openssl, and no entrypoint here), else in the probe image. */
        async probe(script: string, tls = false): Promise<string> {
          const c = await dk.createContainer({
            name: `${PREFIX}-probe-${randomBytes(4).toString("hex")}`,
            Image: tls ? IMAGE : PROBE_IMAGE,
            ...(tls ? { Entrypoint: ["/bin/sh", "-c"] } : {}),
            Cmd: tls ? [script] : ["sh", "-c", script],
            HostConfig: { NetworkMode: netName },
          });
          try {
            await c.start();
            await c.wait();
            return demuxLogs(await c.logs({ stdout: true, stderr: true }));
          } finally {
            await c.remove({ force: true }).catch(() => undefined);
          }
        },
        async close() {
          await dk
            .getContainer(containerName(a.ref))
            .inspect()
            .then(() => net.disconnect({ Container: containerName(a.ref), Force: true }))
            .catch(() => undefined);
          await net.remove().catch(() => undefined);
        },
      };
    } catch (err) {
      await net.remove().catch(() => undefined);
      throw err;
    }
  }

  test(
    "a connection to the forwarder without the token is refused",
    async () => {
      const a = await newAgent();
      const e = await manager.ensureAwake(a.id, "takeover");
      const agentNet = await onAgentNetwork(a);
      try {
        // The forwarder serves TLS 1.3 only: the probe speaks it with openssl, from the agent's network. The certificate
        // is the server's to pin; the token is what this test checks.
        const get = (headers: string) =>
          `(printf 'GET /json/version HTTP/1.1\\r\\nHost: x\\r\\n${headers}\\r\\n'; sleep 2) | ` +
          `openssl s_client -quiet -no_ign_eof -tls1_3 -connect ${agentNet.ip}:9410 2>&1; true`;
        const probe = (headers: string) => agentNet.probe(get(headers), true);
        // With the token it answers, so a refusal below is the token's, not a network fault.
        const withToken = await until(
          () => probe(`Authorization: Bearer ${e.token}\\r\\nConnection: close\\r\\n`),
          (out) => out.includes("HTTP/1.1 200"),
          30_000,
        );
        expect(withToken).toContain("HTTP/1.1 200");
        const none = await probe("Connection: close\\r\\n");
        expect(none).toContain("HTTP/1.1 401");
        expect(none).not.toContain("HTTP/1.1 200");
        const wrong = await probe("Authorization: Bearer wrong\\r\\nConnection: close\\r\\n");
        expect(wrong).toContain("HTTP/1.1 401");
        // A WebSocket upgrade without the token is refused too, before it reaches Chrome.
        const upgrade = await probe("Connection: Upgrade\\r\\nUpgrade: websocket\\r\\n");
        expect(upgrade).toContain("HTTP/1.1 401");
      } finally {
        await agentNet.close();
      }
    },
    TEST_MS,
  );

  test(
    "Chrome's DevTools port isn't reachable from the agent's network",
    async () => {
      const a = await newAgent();
      await manager.ensureAwake(a.id, "takeover");
      const agentNet = await onAgentNetwork(a);
      try {
        // The forwarder is up on that address (the control), and Chrome's own port is not: it listens on 127.0.0.1 only.
        const up = await until(
          () => agentNet.probe(`nc -z -w 3 ${agentNet.ip} 9410 && echo open || echo closed`),
          (out) => out.includes("open") && !out.includes("closed"),
          30_000,
        );
        expect(up).toContain("open");
        expect(
          await agentNet.probe(`nc -z -w 3 ${agentNet.ip} 9222 && echo open || echo closed`),
        ).toContain("closed");
      } finally {
        await agentNet.close();
      }
    },
    TEST_MS,
  );

  /** Runs `script` with sh in the agent's browser container, as its own user; returns stdout and stderr. */
  /** A non-TTY container's multiplexed log (8-byte frame headers: stream, 0, 0, 0, size): stdout and stderr as text. */
  function demuxLogs(buf: Buffer): string {
    const out: Buffer[] = [];
    for (let i = 0; i + 8 <= buf.length; ) {
      const size = buf.readUInt32BE(i + 4);
      out.push(buf.subarray(i + 8, i + 8 + size));
      i += 8 + size;
    }
    return Buffer.concat(out).toString("utf8");
  }

  async function execIn(a: Agent, script: string): Promise<string> {
    const exec = await dk.getContainer(containerName(a.ref)).exec({
      Cmd: ["sh", "-c", script],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({});
    // Docker's multiplexed stream: demuxed here, so no frame header reaches the output.
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on("data", (d: Buffer) => chunks.push(d));
    dk.modem.demuxStream(stream, sink, sink);
    await new Promise<void>((resolve) => stream.on("end", () => resolve()));
    return Buffer.concat(chunks).toString("utf8");
  }

  /** The ICE candidates the `/webrtc?from=<from>` page gathered. */
  async function candidatesOf(from: string): Promise<string[] | undefined> {
    const s = await seenFor("/webrtc-report", from);
    const c = s ? new URLSearchParams(s.search).get("c") : null;
    return c === null ? undefined : (JSON.parse(c) as string[]);
  }

  test(
    "a SOCKS5 proxy with a password (spec §10): the page sees the proxy's address, names resolve at the proxy, WebRTC yields no host candidate, and the password is in no process, env, Cmd or container log",
    async () => {
      const gateway = await browserGateway();
      const pagesPort = new URL(pages.base).port;
      // A ':' and a '#' are fine in tinyproxy's upstream line (F10); '@', quotes and spaces are refused before it.
      const PASSWORD = `pw:with#hash-${randomBytes(6).toString("hex")}`;
      const HIDDEN = "pages-via-proxy.test";
      const socks = await startSocks({
        user: "alice",
        password: PASSWORD,
        hosts: [`${HIDDEN}:${gateway}`],
      });
      try {
        secretValues.set("socks-pw", PASSWORD);
        // The control: a browser with no proxy, for its own address and its WebRTC candidates.
        const plain = await newAgent();
        const a = await newAgent({
          proxy: {
            scheme: "socks5",
            host: gateway,
            port: socks.port,
            username: "alice",
            password: "socks-pw",
          },
        });

        await ok(plain, "open", `${pages.base}/page/direct`);
        const plainIp = (await dk.getContainer(containerName(plain.ref)).inspect()).NetworkSettings
          .Networks[BROWSERS_NET]?.IPAddress;
        expect((await seenFor("/page/direct"))?.remote).toBe(plainIp);
        await ok(plain, "open", `${pages.base}/webrtc?from=plain`);
        const plainCandidates = await candidatesOf("plain");

        // Public IP: the page sees the proxy container's address, never the browser container's.
        await ok(a, "open", `${pages.base}/page/via-proxy`);
        expect(await ok(a, "get", "title")).toBe("via-proxy");
        const proxiedIp = (await dk.getContainer(containerName(a.ref)).inspect()).NetworkSettings
          .Networks[BROWSERS_NET]?.IPAddress;
        const via = await seenFor("/page/via-proxy");
        expect(via?.remote).toBe(socks.ip);
        expect(via?.remote).not.toBe(proxiedIp);

        // DNS: a name only the proxy's resolver knows loads; the browser container can't resolve it itself.
        await ok(a, "open", `http://${HIDDEN}:${pagesPort}/page/by-name`);
        expect(await ok(a, "get", "title")).toBe("by-name");
        expect((await seenFor("/page/by-name"))?.remote).toBe(socks.ip);
        const local = await execIn(a, `getent hosts ${HIDDEN} || echo unresolved`);
        expect(local.trim()).toBe("unresolved");

        // WebRTC: no host candidate (disable_non_proxied_udp); the control without a proxy has one.
        expect((plainCandidates ?? []).filter((c) => / typ host( |$)/.test(c))).not.toEqual([]);
        await ok(a, "open", `${pages.base}/webrtc?from=proxied`);
        const proxiedCandidates = await candidatesOf("proxied");
        expect(proxiedCandidates).toBeDefined();
        expect((proxiedCandidates ?? []).filter((c) => / typ host( |$)/.test(c))).toEqual([]);

        // The password: not in `docker top`, any process's cmdline or environ, the container's env or Cmd, or its log.
        const container = dk.getContainer(containerName(a.ref));
        const top = await container.top({ ps_args: "-eo pid,args" });
        expect(JSON.stringify(top)).not.toContain(PASSWORD);
        const procs = await execIn(
          a,
          'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; tr "\\0" "\\n" < $p/environ 2>/dev/null; done',
        );
        expect(procs).toContain("tinyproxy -c /run/browser/proxy.conf");
        expect(procs).toContain("--proxy-server=http://127.0.0.1:8118");
        expect(procs).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
        expect(procs).not.toContain(PASSWORD);
        const info = await container.inspect();
        expect(JSON.stringify([info.Config, info.Args, info.Path, info.HostConfig])).not.toContain(
          PASSWORD,
        );
        // stdout and stderr both (tinyproxy and the launcher write to stderr), demuxed here and never printed.
        const raw = await container.logs({ stdout: true, stderr: true, follow: false });
        const logs = info.Config.Tty ? raw.toString("utf8") : demuxLogs(raw);
        expect(logs.length).toBeGreaterThan(0);
        expect(logs).not.toContain(PASSWORD);

        console.log(
          `[§10 leak check] page client address via proxy ${via?.remote} (proxy ${socks.ip}, browser ${proxiedIp}; without a proxy ${plainIp}); ` +
            `${HIDDEN} resolved at the proxy only (browser container: ${local.trim()}); ` +
            `WebRTC candidates with the proxy ${JSON.stringify(proxiedCandidates)}, without ${JSON.stringify(plainCandidates)}; ` +
            "password in docker top / /proc cmdline+environ / inspect / docker logs: none",
        );
      } finally {
        secretValues.delete("socks-pw");
        // The agents' containers go in afterEach; the proxy and its network here.
        for (const ag of agents.values()) await dropAgent(ag);
        agents.clear();
        await socks.close();
      }
    },
    TEST_MS,
  );
  // ---- The view (PR 4, Task 4.4): page reads, shortcuts, §16 item 4 ----

  const realClock = {
    now: () => Date.now(),
    set: (fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms);
      return () => clearTimeout(h);
    },
  };
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** The awake browser's controller (a Take over's start). */
  async function awake(a: Agent): Promise<BrowserController> {
    await manager.ensureAwake(a.id, "takeover");
    const c = manager.controller(a.id);
    if (!c) throw new Error("no controller");
    return c;
  }

  /** The browser's page targets, with the session auto-attach gave each. */
  async function pagesOf(c: BrowserController) {
    const r = await c.cdp.send<{ targetInfos: { targetId: string; type: string }[] }>(
      "Target.getTargets",
    );
    return r.targetInfos
      .filter((t) => t.type === "page")
      .map((t) => ({ targetId: t.targetId, sessionId: c.sessions.pageSession(t.targetId) }));
  }

  async function firstPage(c: BrowserController) {
    const p = await until(
      async () => (await pagesOf(c)).find((x) => x.sessionId),
      (x) => x !== undefined,
    );
    if (!p?.sessionId) throw new Error("no page session");
    return { targetId: p.targetId, sessionId: p.sessionId };
  }

  /** An expression's value in a frame, through an isolated world (never Runtime.enable). */
  async function evalIn(
    c: BrowserController,
    sessionId: string,
    frameId: string,
    expression: string,
  ) {
    const w = await c.cdp.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId, worldName: "", grantUniveralAccess: false },
      sessionId,
    );
    const r = await c.cdp.send<{ result?: { value?: unknown } }>(
      "Runtime.evaluate",
      { expression, contextId: w.executionContextId, returnByValue: true, silent: true },
      sessionId,
    );
    return r.result?.value;
  }

  async function click(c: BrowserController, sessionId: string, x: number, y: number) {
    for (const type of ["mousePressed", "mouseReleased"])
      await c.cdp.send(
        "Input.dispatchMouseEvent",
        { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 },
        sessionId,
      );
  }

  test(
    "page reads on a real page (§7.4): label.control, shadow-root focus, a same-origin frame's contentDocument from an isolated world, and an out-of-process iframe through DOM.describeNode",
    async () => {
      const a = await newAgent();
      const c = await awake(a);
      const cross = await secureOrigin(a);
      const iframes: { sessionId: string; targetId: string }[] = [];
      const off = c.cdp.on(
        "Target.attachedToTarget",
        (p: { sessionId: string; targetInfo: { targetId: string; type: string } }) => {
          if (p.targetInfo.type === "iframe")
            iframes.push({ sessionId: p.sessionId, targetId: p.targetInfo.targetId });
        },
      );
      try {
        const { targetId, sessionId } = await firstPage(c);
        await c.cdp.send(
          "Page.navigate",
          { url: `${pages.base}/reads?cross=${encodeURIComponent(cross)}` },
          sessionId,
        );
        const loaded = await until(
          () =>
            evalIn(
              c,
              sessionId,
              targetId,
              `document.readyState === "complete" && !!document.getElementById("same").contentDocument?.getElementById("f")`,
            ),
          (v) => v === true,
        );
        expect(loaded).toBe(true);
        // The cross-site frame runs out of process: its own target, attached under the page.
        const oopif = await until(
          async () => iframes.at(-1),
          (f) => f !== undefined,
        );
        if (!oopif) throw new Error("the cross-site frame was not out of process");
        expect(
          await until(
            () => evalIn(c, oopif.sessionId, oopif.targetId, "document.readyState"),
            (v) => v === "complete",
          ),
        ).toBe("complete");
        const read = new PageRead({ cdp: c.cdp, clock: realClock, sessions: c.sessions });

        // Hit-tests, CSS px of the page.
        expect(await read.hit(sessionId, 50, 15)).toEqual({ editable: true }); // the label: its control
        expect(await read.hit(sessionId, 450, 15)).toEqual({ editable: false }); // plain text
        expect(await read.hit(sessionId, 50, 120)).toEqual({ editable: true }); // the open shadow root's field
        expect(await read.hit(sessionId, 50, 225)).toEqual({ editable: true }); // same-origin frame's field
        expect(await read.hit(sessionId, 250, 280)).toEqual({ editable: false }); // same-origin frame, empty
        // The out-of-process frame: its worlds are made on the first read, which may miss the 50 ms bound.
        await read.hit(sessionId, 50, 375);
        expect(await read.hit(sessionId, 50, 375)).toEqual({ editable: true });
        // Answered (not the unanswered frame's "editable"): its empty part isn't editable.
        expect(await read.hit(sessionId, 250, 430)).toEqual({ editable: false });

        // Focus after real clicks: the box in CSS px of the page.
        await click(c, sessionId, 50, 55);
        expect(await read.focused(sessionId)).toEqual({
          editable: true,
          rect: { x: 0, y: 40, width: 100, height: 30 },
        });
        await click(c, sessionId, 50, 120);
        expect(await read.focused(sessionId)).toEqual({
          editable: true,
          rect: { x: 0, y: 100, width: 200, height: 40 },
        });
        await click(c, sessionId, 50, 225);
        expect(await read.focused(sessionId)).toEqual({
          editable: true,
          rect: { x: 10, y: 210, width: 100, height: 30 },
        });
        await click(c, sessionId, 50, 375);
        await read.focused(sessionId);
        // The out-of-process frame's own field, not the frame's box (what an unanswered frame gives).
        expect(await read.focused(sessionId)).toEqual({
          editable: true,
          rect: { x: 10, y: 360, width: 100, height: 30 },
        });
        await click(c, sessionId, 450, 15);
        expect(await read.focused(sessionId)).toEqual({ editable: false });
      } finally {
        off();
      }
    },
    TEST_MS,
  );

  test("§8.4 shortcuts (design N7): through Input.dispatchKeyEvent, which chords act on Chromium's own UI; every one that does is in the server's drop list", async () => {
    let a = await newAgent();
    let c = await awake(a);
    let read = new PageRead({ cdp: c.cdp, clock: realClock, sessions: c.sessions });
    /** A step that must answer: a hang is recorded with its name instead of the whole test's timeout. */
    const bounded = <T>(what: string, p: Promise<T>, ms = 5000) =>
      Promise.race([
        p,
        sleepMs(ms).then(() => {
          throw new Error(`${what} did not answer within ${ms} ms`);
        }),
      ]);
    /** What a shortcut could change: the page targets, the other targets, the tab in front, the window, the viewport. */
    const state = async (base: { targetId: string; sessionId: string }) => {
      const all = (
        await bounded(
          "Target.getTargets",
          c.cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>(
            "Target.getTargets",
          ),
        )
      ).targetInfos;
      const ps = all.filter((t) => t.type === "page");
      const visible: string[] = [];
      for (const p of ps) {
        const sid = c.sessions.pageSession(p.targetId);
        if (
          sid &&
          (await bounded("visibility", read.visibility(sid)).catch(() => "unknown")) === "visible"
        )
          visible.push(p.targetId);
      }
      const window = await bounded(
        "Browser.getWindowForTarget",
        c.cdp.send<{ bounds: object }>("Browser.getWindowForTarget", {
          targetId: base.targetId,
        }),
        2000,
      ).then(
        (r) => JSON.stringify(r.bounds),
        () => "gone",
      );
      const viewport = await bounded(
        "Runtime.evaluate",
        c.cdp.send<{ result: { value?: unknown } }>(
          "Runtime.evaluate",
          { expression: 'innerWidth + "x" + innerHeight', returnByValue: true },
          base.sessionId,
        ),
        2000,
      ).then(
        (r) => String(r.result.value),
        () => "no answer",
      );
      return {
        pages: ps.map((p) => `${p.targetId} ${p.url.split(":")[0]}`).sort(),
        others: all
          .filter((t) => t.type !== "page")
          .map((t) => `${t.type} ${t.url.split(":")[0]}`)
          .sort(),
        visible,
        window,
        viewport,
      };
    };
    /** Two pages, the first in front and focused, and a tab closed before: each shortcut starts from the same place. */
    const baseline = async () => {
      let ps = await pagesOf(c);
      while (ps.length < 2) {
        await c.cdp.send("Target.createTarget", { url: `${pages.base}/page/tab${ps.length}` });
        ps = await pagesOf(c);
      }
      for (const p of ps.slice(2)) await c.cdp.send("Target.closeTarget", { targetId: p.targetId });
      // A closed tab for Ctrl+Shift+T to reopen.
      const extra = await c.cdp.send<{ targetId: string }>("Target.createTarget", {
        url: `${pages.base}/page/closed`,
      });
      await c.cdp.send("Target.closeTarget", { targetId: extra.targetId });
      const base = await until(
        async () => {
          const ps = await pagesOf(c);
          return ps.some((p) => p.targetId === extra.targetId)
            ? undefined
            : ps.find((p) => p.sessionId);
        },
        (p) => p !== undefined,
      );
      if (!base?.sessionId) throw new Error("no page session");
      const b = { targetId: base.targetId, sessionId: base.sessionId };
      await c.cdp.send("Target.activateTarget", { targetId: base.targetId });
      await bounded("click", click(c, base.sessionId, 5, 5)).catch(() => {});
      const before = await until(
        () => state(b),
        (s) => s.pages.length === 2 && s.visible.length === 1,
      );
      return { base: b, before };
    };

    type Key = { key: string; code: string };
    const MOD: Record<string, Key & { bit: number }> = {
      Ctrl: { key: "Control", code: "ControlLeft", bit: 2 },
      Shift: { key: "Shift", code: "ShiftLeft", bit: 8 },
      Alt: { key: "Alt", code: "AltLeft", bit: 1 },
      "⌘": { key: "Meta", code: "MetaLeft", bit: 4 },
    };
    const letter = (l: string, shift: boolean): Key => ({
      key: shift ? l : l.toLowerCase(),
      code: `Key${l}`,
    });
    const named = (k: string): Key => ({ key: k, code: k });
    /** "Ctrl+Shift+T" → its modifiers and key. */
    const parse = (name: string) => {
      const parts = name.split("+");
      const last = parts.pop() as string;
      const mods = parts.map((m) => MOD[m] as Key & { bit: number });
      const shift = parts.includes("Shift");
      const k = /^[A-Z]$/.test(last)
        ? letter(last, shift)
        : /^[0-9]$/.test(last)
          ? { key: last, code: `Digit${last}` }
          : named(last);
      return { mods, k };
    };
    const SHORTCUTS = [
      // Controls: editing chords, ⌘ (no accelerator on Linux) and plain keys.
      "Ctrl+A",
      "Ctrl+Z",
      "Ctrl+Backspace",
      "⌘T",
      "⌘W",
      "⌘N",
      "F5",
      "F6",
      // Tabs and windows.
      "Ctrl+Tab",
      "Ctrl+Shift+Tab",
      "Ctrl+PageDown",
      "Ctrl+PageUp",
      "Ctrl+1",
      "Ctrl+9",
      "Alt+1",
      "Ctrl+W",
      "Ctrl+F4",
      "Ctrl+N",
      "Ctrl+T",
      "Ctrl+Shift+T",
      "Ctrl+Shift+N",
      "Ctrl+Shift+W",
      "Ctrl+Shift+Q",
      "Alt+F4",
      // Dialogs, browser pages and the window's chrome.
      "Ctrl+O",
      "Ctrl+S",
      "Ctrl+P",
      "Ctrl+H",
      "Ctrl+J",
      "Ctrl+L",
      "Ctrl+D",
      "Ctrl+U",
      "Ctrl+Shift+O",
      "Ctrl+Shift+B",
      "Ctrl+Shift+Delete",
      "Ctrl+Shift+I",
      "Ctrl+Shift+J",
      "Shift+Escape",
      "Alt+F",
      "F10",
      "F11",
      "F12",
    ].map((n) => n.replace(/^⌘/, "⌘+"));
    type Result = {
      changed: string[];
      hung?: string;
      inputAfter: boolean;
    };
    const results: Record<string, Result> = {};
    /** What changed, before and after, per shortcut that changed something. */
    const details: Record<string, object> = {};
    let fresh = true;
    for (const name of SHORTCUTS) {
      // A fresh browser after one that acted or hung: it can leave the tab's input waiting.
      if (!fresh) {
        await dropAgent(a);
        agents.delete(a.id);
        a = await newAgent();
        c = await awake(a);
        read = new PageRead({ cdp: c.cdp, clock: realClock, sessions: c.sessions });
      }
      const { base, before } = await baseline();
      const { mods, k } = parse(name);
      const bits = mods.reduce((n, m) => n | m.bit, 0);
      const key = (event: "down" | "up", x: Key, modifiers: number) =>
        ({ type: "key", event, key: x.key, code: x.code, modifiers }) as const;
      let held = 0;
      const seq: ReturnType<typeof key>[] = [];
      for (const m of mods) {
        held |= m.bit;
        seq.push(key("down", m, held));
      }
      seq.push(key("down", k, bits), key("up", k, bits));
      for (const m of [...mods].reverse()) {
        held &= ~m.bit;
        seq.push(key("up", m, held));
      }
      let hung = "";
      // As the view would send them unfiltered: the driver's events through the same mapping, on the shown tab.
      for (const e of seq)
        for (const params of keyEvents(e))
          await bounded(
            "Input.dispatchKeyEvent",
            c.cdp.send("Input.dispatchKeyEvent", params, base.sessionId),
            3000,
          ).catch((err: Error) => {
            hung ||= `${params.type} ${params.key}: ${err.message}`;
          });
      await sleepMs(700);
      const after = await state(base).catch(() => undefined);
      // Whether a page still takes input afterwards (a plain key answers).
      const page = after ? (await pagesOf(c).catch(() => [])).find((p) => p.sessionId) : undefined;
      const inputAfter = page?.sessionId
        ? await bounded(
            "a plain key",
            c.cdp.send(
              "Input.dispatchKeyEvent",
              { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
              page.sessionId,
            ),
            3000,
          ).then(
            () => true,
            () => false,
          )
        : false;
      const changed = after
        ? (Object.keys(before) as (keyof typeof before)[]).filter(
            (f) => JSON.stringify(after[f]) !== JSON.stringify(before[f]),
          )
        : ["browser"];
      results[name] = { changed, ...(hung ? { hung } : {}), inputAfter };
      fresh = changed.length === 0 && !hung && inputAfter;
      if (changed.length)
        details[name] = after
          ? Object.fromEntries(
              changed.map((f) => [
                f,
                [before[f as keyof typeof before], after[f as keyof typeof after]],
              ]),
            )
          : { browser: "gone" };
    }
    const acts = (n: string) => {
      const r = results[n];
      return !!r && (r.changed.length > 0 || !!r.hung || !r.inputAfter);
    };
    const dropped = (n: string) => {
      const { mods, k } = parse(n);
      return (
        droppedShortcut({ ...k, modifiers: mods.reduce((b, m) => b | m.bit, 0) }) !== undefined
      );
    };
    // The measurement, for spec §8.4: written where BROWNIE_BROWSER_SHORTCUTS_OUT says.
    const out = process.env.BROWNIE_BROWSER_SHORTCUTS_OUT;
    if (out)
      await writeFile(
        out,
        JSON.stringify({ acting: SHORTCUTS.filter(acts), results, details }, null, 1),
      );
    // Recorded in spec §8.4. Every chord that acts on Chromium's UI is in the server's drop list (and the client's).
    expect(SHORTCUTS.filter((n) => acts(n) && !dropped(n))).toEqual([]);
    // The controls pass and act on nothing.
    for (const n of ["Ctrl+A", "Ctrl+Z", "Ctrl+Backspace", "⌘+T", "⌘+W", "⌘+N", "F5"]) {
      expect(dropped(n)).toBe(false);
      expect(acts(n)).toBe(false);
    }
  }, 900_000);

  test(
    "§16 item 4: frames arrive while watched and stop with no viewer; paste types into a test field; navigate loads a page",
    async () => {
      const a = await newAgent();
      const c = await awake(a);
      const { targetId, sessionId } = await firstPage(c);
      const sent = vi.spyOn(c.cdp, "send");
      let cdpFrames = 0;
      const offFrames = c.cdp.on("Page.screencastFrame", () => {
        cdpFrames++;
      });
      try {
        const views = new BrowserViews({ manager, log });
        const got: ViewportServerMessage[] = [];
        let ack: (seq: number) => void = () => {};
        const v = views.open(a.id, {
          maxFps: 8,
          off: () => {},
          send: (m) => {
            got.push(m);
            // The browser acks each frame once drawn.
            if (m.type === "frame") queueMicrotask(() => ack(m.seq));
          },
        });
        ack = (seq) => v.ack(seq);
        const frames = () => got.filter((m) => m.type === "frame").length;
        expect(got[0]).toEqual({ type: "browser", state: "awake" });
        await until(
          async () => frames(),
          (n) => n > 0,
        );
        expect(frames()).toBeGreaterThan(0);
        await until(
          async () => got.some((m) => m.type === "tabs" && m.active === targetId),
          (x) => x,
        );

        // navigate: the typed address, normalised, loads in the shown tab.
        await v.command({ type: "navigate", url: `${pages.base}/reads` });
        expect((await seenFor("/reads"))?.path).toBe("/reads");
        await until(
          async () => got.some((m) => m.type === "tabs" && m.tabs.some((t) => t.title === "reads")),
          (x) => x,
        );
        await until(
          () => evalIn(c, sessionId, targetId, "document.readyState"),
          (s) => s === "complete",
        );

        // paste: a click on the field answers focus (frame px), then one insertText types the text.
        await v.command({ type: "mouse", event: "press", x: 50, y: 55, button: "left", clicks: 1 });
        await v.command({
          type: "mouse",
          event: "release",
          x: 50,
          y: 55,
          button: "left",
          clicks: 1,
        });
        expect(got.filter((m) => m.type === "focus").at(-1)).toEqual({
          type: "focus",
          editable: true,
          rect: { x: 0, y: 40, width: 100, height: 30 },
        });
        await v.command({ type: "paste", text: "pasted ✓ 😀 text" });
        expect(
          await until(
            () => evalIn(c, sessionId, targetId, `document.getElementById("named").value`),
            (x) => x === "pasted ✓ 😀 text",
          ),
        ).toBe("pasted ✓ 😀 text");
        expect(sent.mock.calls.filter(([m]) => m === "Input.insertText")).toHaveLength(1);

        // A busy page keeps the capture going while watched...
        await v.command({ type: "navigate", url: `${pages.base}/busy` });
        await until(
          async () => got.some((m) => m.type === "tabs" && m.tabs.some((t) => t.title === "busy")),
          (x) => x,
        );
        const atBusy = frames();
        await until(
          async () => frames(),
          (n) => n > atBusy + 3,
        );
        // ...and nothing captures with no viewer.
        v.close();
        await sleepMs(500);
        const calls = sent.mock.calls.length;
        const events = cdpFrames;
        await sleepMs(2000);
        const later = sent.mock.calls.slice(calls).map(([m]) => m);
        expect(
          later.filter((m) => m === "Page.captureScreenshot" || m === "Page.startScreencast"),
        ).toEqual([]);
        expect(cdpFrames).toBe(events);
        console.log(
          `[§16 item 4] frames while watched: ${frames()}; capture calls in the 2 s after the last viewer left: ${later.length}`,
        );
      } finally {
        offFrames();
        sent.mockRestore();
      }
    },
    TEST_MS,
  );
});
