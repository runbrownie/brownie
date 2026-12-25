import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { brandHeader, chromeMetadata } from "./brands.ts";
import { CdpClient, FORBIDDEN_METHODS } from "./cdp-client.ts";
import { BrowserController, FETCH_PATTERNS } from "./controller.ts";
import { type BrowserEndpoint, BrowserManager, type BrowserState } from "./manager.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser, loopbackEndpoint } from "./testing/fake-cdp.ts";
import { fakeForwarderExec } from "./testing/fake-forwarder.ts";
import { testForwarderCert } from "./testing/forwarder-cert.ts";
import { folderStorage, thisMachineBrowser } from "./testing/storage.ts";

const AGENT = "0123456789abcdef-agent";
const REF = "agent-ref1";
const IMAGE = "ghcr.io/runbrownie/brownie/browser:latest";

let workdir: string;
let cdp: FakeCdpBrowser;
let logCalls: { level: string; args: unknown[] }[];
let log: FastifyBaseLogger;

const endpoint = (): BrowserEndpoint =>
  loopbackEndpoint(cdp.port, cdp.token, `/devtools/browser/${cdp.browserId}`);

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-ctl-work-")));
  cdp = await createFakeCdpBrowser();
  logCalls = [];
  const rec =
    (level: string) =>
    (...args: unknown[]) =>
      void logCalls.push({ level, args });
  log = {
    trace: rec("trace"),
    debug: rec("debug"),
    info: rec("info"),
    warn: rec("warn"),
    error: rec("error"),
    fatal: rec("fatal"),
    child: () => log,
    level: "info",
    silent: rec("silent"),
  } as unknown as FastifyBaseLogger;
});

afterEach(async () => {
  vi.useRealTimers();
  await cdp.close();
  await rm(workdir, { recursive: true, force: true });
});

describe("BrowserController", () => {
  test("attach sets Browser.setDownloadBehavior allow with the agent's downloads path", async () => {
    const downloadsDir = path.join(workdir, "downloads");
    const c = await BrowserController.attach(endpoint(), { downloadsDir, log });
    try {
      const call = cdp.calls.find((x) => x.method === "Browser.setDownloadBehavior");
      expect(call).toEqual({
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allow", downloadPath: downloadsDir, eventsEnabled: false },
      });
      expect(cdp.connections).toBe(1);
      // The browser-level connection: never a session for this.
      expect(call?.sessionId).toBeUndefined();
    } finally {
      c.dispose();
    }
  });

  test("attach fails, and closes its connection, when the downloads setting is refused", async () => {
    cdp.failNext("Browser.setDownloadBehavior");
    const err = await BrowserController.attach(endpoint(), {
      downloadsDir: path.join(workdir, "downloads"),
      log,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(cdp.openSockets).toBe(0));
  });

  test("attach with a wrong token rejects instead of pending", async () => {
    const err = await BrowserController.attach(
      { ...endpoint(), token: "wrong" },
      { downloadsDir: workdir, log },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(cdp.token);
  });

  test("close sends Browser.close and resolves when the browser goes away, without a drop", async () => {
    const c = await BrowserController.attach(endpoint(), { downloadsDir: workdir, log });
    const drop = vi.fn();
    c.onDrop(drop);
    await c.close();
    expect(cdp.calls.map((x) => x.method)).toContain("Browser.close");
    await new Promise((r) => setTimeout(r, 20));
    expect(drop).not.toHaveBeenCalled();
    c.dispose();
  });

  test("dispose ends the connection without a drop and without Browser.close", async () => {
    const c = await BrowserController.attach(endpoint(), { downloadsDir: workdir, log });
    const drop = vi.fn();
    c.onDrop(drop);
    c.dispose();
    await vi.waitFor(() => expect(cdp.openSockets).toBe(0));
    expect(drop).not.toHaveBeenCalled();
    expect(cdp.calls.map((x) => x.method)).not.toContain("Browser.close");
  });

  test("a dropped connection fires onDrop once", async () => {
    const c = await BrowserController.attach(endpoint(), { downloadsDir: workdir, log });
    const drop = vi.fn();
    c.onDrop(drop);
    cdp.dropConnections();
    await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(1));
    c.dispose();
    expect(drop).toHaveBeenCalledTimes(1);
  });

  test("onDrop registered after the connection dropped fires at once, once", async () => {
    const c = await BrowserController.attach(endpoint(), { downloadsDir: workdir, log });
    const first = vi.fn();
    c.onDrop(first);
    cdp.dropConnections();
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));

    const late = vi.fn();
    c.onDrop(late);
    expect(late).toHaveBeenCalledTimes(1);
    c.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(late).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
  });

  test("a closeOnly attach skips the brand setup: a failing /json/version and a hanging setAutoAttach can't stop the close", async () => {
    cdp.ready = false; // /json/version answers 502
    cdp.neverAnswer("Target.setAutoAttach");
    const hits = cdp.versionHits;
    const c = await BrowserController.attach(endpoint(), {
      downloadsDir: workdir,
      log,
      closeOnly: true,
    });
    await c.close();
    expect(cdp.versionHits).toBe(hits);
    expect(cdp.calls.map((x) => x.method)).toEqual(["Browser.close"]);
    c.dispose();
  });

  test("onDrop registered after dispose never fires", async () => {
    const c = await BrowserController.attach(endpoint(), { downloadsDir: workdir, log });
    c.dispose();
    await vi.waitFor(() => expect(cdp.openSockets).toBe(0));
    const late = vi.fn();
    c.onDrop(late);
    await new Promise((r) => setTimeout(r, 20));
    expect(late).not.toHaveBeenCalled();
  });
});

describe("BrowserController: the brand list (spec §5.1)", () => {
  const AUTO = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  const opts = () => ({ downloadsDir: workdir, log, agent: AGENT, arch: "arm" as const });
  const methodsFor = (sessionId?: string) =>
    cdp.calls.filter((c) => c.sessionId === sessionId).map((c) => c.method);

  test("attach turns on browser-level auto-attach, paused, flat", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      expect(cdp.calls).toContainEqual({ method: "Target.setAutoAttach", params: AUTO });
    } finally {
      c.dispose();
    }
  });

  test("existing targets are attached at controller start", async () => {
    const [existing] = [...cdp.targets.values()];
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      await vi.waitFor(() => expect(existing?.sessionId).toBeDefined());
      const s = existing?.sessionId;
      await vi.waitFor(() =>
        expect(methodsFor(s).sort()).toEqual(
          [
            "Emulation.setUserAgentOverride",
            "Runtime.runIfWaitingForDebugger",
            "Target.setAutoAttach",
          ].sort(),
        ),
      );
      const override = cdp.calls.find(
        (x) => x.sessionId === s && x.method === "Emulation.setUserAgentOverride",
      );
      // /json/version's User-Agent unchanged, and the Chrome list for its Browser version.
      expect(override?.params).toEqual({
        userAgent: "Mozilla/5.0",
        userAgentMetadata: chromeMetadata("158.0.7000.0", "arm"),
      });
      expect(cdp.calls).toContainEqual({
        method: "Target.setAutoAttach",
        params: AUTO,
        sessionId: s,
      });
    } finally {
      c.dispose();
    }
  });

  test("a new target gets the override, child auto-attach and runIfWaitingForDebugger sent without awaiting each other", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      cdp.neverAnswer("Emulation.setUserAgentOverride");
      const t = cdp.openPopup([...cdp.targets.keys()][0] ?? "", "https://example.com/");
      await vi.waitFor(() => expect(t.sessionId).toBeDefined());
      // The override is never answered: the other two still went out, so the popup resumes (T6, F1).
      await vi.waitFor(() =>
        expect(methodsFor(t.sessionId)).toEqual(
          expect.arrayContaining([
            "Emulation.setUserAgentOverride",
            "Target.setAutoAttach",
            "Runtime.runIfWaitingForDebugger",
          ]),
        ),
      );
      // And the override was the first sent: nothing waited on it.
      expect(methodsFor(t.sessionId)[0]).toBe("Emulation.setUserAgentOverride");
    } finally {
      c.dispose();
    }
  });

  test("a target that isn't waiting for the debugger isn't resumed", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const t = cdp.attachTarget({ type: "iframe", waitingForDebugger: false });
      await vi.waitFor(() => expect(methodsFor(t.sessionId)).toContain("Target.setAutoAttach"));
      // A probe after it on the same connection: anything the controller sent for it has arrived.
      await c.cdp.send("Browser.getVersion");
      expect(methodsFor(t.sessionId)).not.toContain("Runtime.runIfWaitingForDebugger");
    } finally {
      c.dispose();
    }
  });

  test("worker targets use Network.setUserAgentOverride", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      for (const type of ["worker", "shared_worker", "service_worker"]) {
        const t = cdp.attachTarget({ type });
        await vi.waitFor(() =>
          expect(methodsFor(t.sessionId)).toContain("Runtime.runIfWaitingForDebugger"),
        );
        expect(methodsFor(t.sessionId)).toContain("Network.setUserAgentOverride");
        expect(methodsFor(t.sessionId)).not.toContain("Emulation.setUserAgentOverride");
        const call = cdp.calls.find(
          (x) => x.sessionId === t.sessionId && x.method === "Network.setUserAgentOverride",
        );
        expect(call?.params.userAgentMetadata).toEqual(chromeMetadata("158.0.7000.0", "arm"));
      }
    } finally {
      c.dispose();
    }
  });

  test("a refused override is logged with the agent and target type, and the target is resumed anyway", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      // The existing tab's attach first, so the refusal lands on the iframe's.
      const [existing] = [...cdp.targets.values()];
      await vi.waitFor(() =>
        expect(methodsFor(existing?.sessionId)).toContain("Emulation.setUserAgentOverride"),
      );
      cdp.failNext("Emulation.setUserAgentOverride");
      const t = cdp.attachTarget({ type: "iframe" });
      await vi.waitFor(() =>
        expect(methodsFor(t.sessionId)).toContain("Runtime.runIfWaitingForDebugger"),
      );
      await vi.waitFor(() =>
        expect(logCalls).toContainEqual(
          expect.objectContaining({
            level: "warn",
            args: expect.arrayContaining([
              expect.objectContaining({ agent: AGENT, targetType: "iframe" }),
            ]),
          }),
        ),
      );
    } finally {
      c.dispose();
    }
  });

  test.each(["Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"])(
    "a failed child %s is logged at debug with the agent and target type",
    async (method) => {
      const c = await BrowserController.attach(endpoint(), opts());
      try {
        const [existing] = [...cdp.targets.values()];
        await vi.waitFor(() =>
          expect(methodsFor(existing?.sessionId)).toContain("Runtime.runIfWaitingForDebugger"),
        );
        cdp.failNext(method);
        const t = cdp.attachTarget({ type: "iframe" });
        await vi.waitFor(() =>
          expect(methodsFor(t.sessionId)).toContain("Runtime.runIfWaitingForDebugger"),
        );
        await vi.waitFor(() =>
          expect(logCalls).toContainEqual(
            expect.objectContaining({
              level: "debug",
              args: expect.arrayContaining([
                expect.objectContaining({ agent: AGENT, targetType: "iframe" }),
              ]),
            }),
          ),
        );
      } finally {
        c.dispose();
      }
    },
  );

  test("no forbidden method is ever sent", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const [first] = [...cdp.targets.keys()];
      const popup = cdp.openPopup(first ?? "");
      const frame = cdp.attachTarget({ type: "iframe" });
      const worker = cdp.attachTarget({ type: "service_worker" });
      for (const t of [popup, frame, worker])
        await vi.waitFor(() =>
          expect(methodsFor(t.sessionId)).toContain("Runtime.runIfWaitingForDebugger"),
        );
      const sent = cdp.calls.map((x) => x.method);
      expect(sent.length).toBeGreaterThan(10);
      for (const m of sent) {
        expect(FORBIDDEN_METHODS).not.toContain(m);
        expect(m).not.toMatch(/^(Console|Debugger|Log)\./);
        expect(m).not.toBe("Runtime.enable");
      }
    } finally {
      c.dispose();
    }
  });
});

describe("BrowserController: the document request rewrite (spec §5.1, T5)", () => {
  const opts = () => ({ downloadsDir: workdir, log, agent: AGENT, arch: "arm" as const });
  const META = chromeMetadata("158.0.7000.0", "arm");
  const CHROME_UA = brandHeader(META.brands);
  const CHROME_FULL = brandHeader(META.fullVersionList);
  /** Chromium's own lists, as the first request of a new target carries them before the override lands (F2). */
  const CHROMIUM_UA = '"Chromium";v="158", "Not.A/Brand";v="24"';
  const CHROMIUM_FULL = '"Chromium";v="158.0.7000.0", "Not.A/Brand";v="24.0.0.0"';
  const continued = (requestId: string) =>
    cdp.calls.find((x) => x.method === "Fetch.continueRequest" && x.params.requestId === requestId);

  test("Fetch.enable patterns are Document at the Request stage only", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const enables = cdp.calls.filter((x) => x.method === "Fetch.enable");
      // Browser level (no session): every target's document requests, and nothing else.
      expect(enables).toEqual([
        {
          method: "Fetch.enable",
          params: {
            patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
          },
        },
      ]);
      expect(enables[0]?.params).toEqual({ patterns: FETCH_PATTERNS });
      // Sent before the browser-level auto-attach: a target attached from then on has its first request paused.
      const methods = cdp.calls.filter((x) => !x.sessionId).map((x) => x.method);
      expect(methods.indexOf("Fetch.enable")).toBeGreaterThanOrEqual(0);
      expect(methods.indexOf("Fetch.enable")).toBeLessThan(methods.indexOf("Target.setAutoAttach"));
    } finally {
      c.dispose();
    }
  });

  test("a rejected Fetch.continueRequest is logged at debug only and the next paused request is still continued", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      cdp.failNext("Fetch.continueRequest");
      const refused = cdp.pauseRequest({ url: "https://example.com/a", headers: {} });
      await vi.waitFor(() =>
        expect(logCalls.filter((l) => l.level === "debug").map((l) => l.args[1])).toContain(
          "browser request continue failed",
        ),
      );
      expect(continued(refused)).toBeDefined();
      const next = cdp.pauseRequest({
        url: "https://example.com/b",
        headers: { "sec-ch-ua": CHROMIUM_UA },
      });
      await vi.waitFor(() => expect(continued(next)).toBeDefined());
      expect(continued(next)?.params).toEqual({
        requestId: next,
        headers: [{ name: "sec-ch-ua", value: CHROME_UA }],
      });
      // The URL stays out of the log.
      expect(JSON.stringify(logCalls)).not.toContain("example.com");
    } finally {
      c.dispose();
    }
  });

  test("a malformed paused event never throws or hangs, and the next paused request is still continued", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      for (const params of [
        null,
        "paused",
        {},
        { requestId: "m-1" },
        { requestId: "m-2", request: null },
        { requestId: "m-3", request: { headers: "not headers" } },
        { requestId: "m-4", request: { headers: null } },
      ])
        cdp.pauseRaw(params);
      const next = cdp.pauseRequest({
        url: "https://example.com/",
        headers: { "sec-ch-ua": CHROMIUM_UA },
      });
      await vi.waitFor(() => expect(continued(next)).toBeDefined());
      expect(continued(next)?.params).toEqual({
        requestId: next,
        headers: [{ name: "sec-ch-ua", value: CHROME_UA }],
      });
      // Each one with an id was continued untouched rather than left paused.
      for (const id of ["m-1", "m-2", "m-3", "m-4"])
        expect(continued(id)?.params).toEqual({ requestId: id });
      await c.cdp.send("Browser.getVersion");
    } finally {
      c.dispose();
    }
  });

  test("a paused document request with the Chromium-only sec-ch-ua continues with the Chrome list in sec-ch-ua and sec-ch-ua-full-version-list", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const id = cdp.pauseRequest({
        url: "https://example.com/",
        headers: {
          "Upgrade-Insecure-Requests": "1",
          "User-Agent": "Mozilla/5.0",
          "sec-ch-ua": CHROMIUM_UA,
          "sec-ch-ua-mobile": "?0",
          "sec-ch-ua-platform": '"Linux"',
          "sec-ch-ua-full-version-list": CHROMIUM_FULL,
        },
      });
      await vi.waitFor(() => expect(continued(id)).toBeDefined());
      expect(continued(id)).toEqual({
        method: "Fetch.continueRequest",
        params: {
          requestId: id,
          // Every header kept, in order; only the two lists replaced.
          headers: [
            { name: "Upgrade-Insecure-Requests", value: "1" },
            { name: "User-Agent", value: "Mozilla/5.0" },
            { name: "sec-ch-ua", value: CHROME_UA },
            { name: "sec-ch-ua-mobile", value: "?0" },
            { name: "sec-ch-ua-platform", value: '"Linux"' },
            { name: "sec-ch-ua-full-version-list", value: CHROME_FULL },
          ],
        },
      });
      expect(CHROME_UA).toContain('"Google Chrome"');
    } finally {
      c.dispose();
    }
  });

  test("only the lists the request carries are rewritten: no sec-ch-ua-full-version-list is added", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const id = cdp.pauseRequest({
        url: "https://example.com/",
        headers: { "Sec-CH-UA": CHROMIUM_UA, Accept: "text/html" },
      });
      await vi.waitFor(() => expect(continued(id)).toBeDefined());
      expect(continued(id)?.params).toEqual({
        requestId: id,
        headers: [
          { name: "Sec-CH-UA", value: CHROME_UA },
          { name: "Accept", value: "text/html" },
        ],
      });
    } finally {
      c.dispose();
    }
  });

  test("one already right continues with no headers param", async () => {
    const c = await BrowserController.attach(endpoint(), opts());
    try {
      const right = cdp.pauseRequest({
        url: "https://example.com/",
        headers: { "sec-ch-ua": CHROME_UA, "sec-ch-ua-full-version-list": CHROME_FULL },
      });
      // A request with no client hints at all (an insecure origin): nothing to rewrite either.
      const none = cdp.pauseRequest({ url: "http://example.com/", headers: { Accept: "*/*" } });
      await vi.waitFor(() => expect(continued(right)).toBeDefined());
      await vi.waitFor(() => expect(continued(none)).toBeDefined());
      expect(continued(right)?.params).toEqual({ requestId: right });
      expect(continued(none)?.params).toEqual({ requestId: none });
    } finally {
      c.dispose();
    }
  });

  test("a refused Fetch.enable fails the attach and closes its connection", async () => {
    cdp.failNext("Fetch.enable");
    const err = await BrowserController.attach(endpoint(), opts()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(cdp.openSockets).toBe(0));
  });

  test("a closeOnly attach intercepts nothing", async () => {
    const c = await BrowserController.attach(endpoint(), { ...opts(), closeOnly: true });
    try {
      await c.cdp.send("Browser.getVersion");
      expect(cdp.calls.map((x) => x.method)).not.toContain("Fetch.enable");
    } finally {
      c.dispose();
    }
  });
});

describe("CdpClient", () => {
  test("send refuses Runtime.enable, Console.enable, Log.enable and Debugger.enable without writing to the socket", async () => {
    const client = await CdpClient.connect(endpoint());
    try {
      expect([...FORBIDDEN_METHODS].sort()).toEqual(
        ["Console.enable", "Debugger.enable", "Log.enable", "Runtime.enable"].sort(),
      );
      for (const m of [...FORBIDDEN_METHODS, "Console.clearMessages", "Debugger.pause"]) {
        expect(() => client.send(m)).toThrow(/never sent/);
        expect(() => client.send(m, {}, "s1")).toThrow(/never sent/);
      }
      // Frames are ordered: once this answers, anything sent before it reached the browser.
      await client.send("Browser.getVersion");
      expect(cdp.calls.map((c) => c.method)).toEqual(["Browser.getVersion"]);
    } finally {
      client.close();
    }
  });

  test("send resolves results, rejects CDP errors, routes events with their session and keys ids per connection", async () => {
    const a = await CdpClient.connect(endpoint());
    const b = await CdpClient.connect(endpoint());
    try {
      const v = await a.send<{ product: string }>("Browser.getVersion");
      expect(v.product).toMatch(/^Chrome\//);
      cdp.failNext("Target.activateTarget");
      await expect(a.send("Target.activateTarget", { targetId: "x" })).rejects.toThrow(
        /Target.activateTarget failed/,
      );
      // Each connection numbers its own requests: b's first id is answered as b's.
      expect(await b.send("Page.createIsolatedWorld", { frameId: "F" }, "s1")).toEqual({
        executionContextId: 1,
      });
      expect(cdp.calls.at(-1)).toEqual({
        method: "Page.createIsolatedWorld",
        params: { frameId: "F" },
        sessionId: "s1",
      });

      const seen: { params: unknown; sessionId?: string }[] = [];
      const off = a.on("Target.attachedToTarget", (params, sessionId) =>
        seen.push({ params, sessionId }),
      );
      await a.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      await vi.waitFor(() => expect(seen.length).toBe(1));
      off();
      cdp.attachTarget();
      await a.send("Browser.getVersion");
      expect(seen.length).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });

  test("pipelined sends all go out before any answer", async () => {
    const client = await CdpClient.connect(endpoint());
    try {
      cdp.neverAnswer("Emulation.setUserAgentOverride");
      const pending = client.send("Emulation.setUserAgentOverride", { userAgent: "x" }, "s1");
      pending.catch(() => {});
      await client.send("Runtime.runIfWaitingForDebugger", {}, "s1");
      expect(cdp.calls.map((c) => c.method)).toEqual([
        "Emulation.setUserAgentOverride",
        "Runtime.runIfWaitingForDebugger",
      ]);
    } finally {
      client.close();
    }
  });

  test("a close rejects the pending sends, fires onClose once and refuses later sends", async () => {
    const client = await CdpClient.connect(endpoint());
    cdp.neverAnswer("Browser.getVersion");
    const pending = client.send("Browser.getVersion");
    const closed = vi.fn();
    client.onClose(closed);
    cdp.dropConnections();
    await expect(pending).rejects.toThrow(/closed/);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    await expect(client.send("Browser.getVersion")).rejects.toThrow(/closed/);
    client.close();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  test("connect asks for no permessage-deflate", async () => {
    const client = await CdpClient.connect(endpoint());
    try {
      expect(cdp.lastExtensions).toBeUndefined();
    } finally {
      client.close();
    }
  });
});

describe("BrowserManager with the controller", () => {
  test("a dropped connection fires onDrop; BrowserManager then closes the agent's relay sockets, reports unreachable while the container runs, and reconnects only on the next ensureAwake", async () => {
    const docker = new FakeDockerClient();
    docker.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
    // The manager's forwarder serves TLS with the certificate the container's exec printed.
    await cdp.close();
    cdp = await createFakeCdpBrowser({ tls: testForwarderCert() });
    fakeForwarderExec(docker, {
      cert: testForwarderCert(),
      onToken: (_c, token) => {
        cdp.token = token;
      },
    });
    docker.portFor = () => cdp.port;
    const m = new BrowserManager({
      config: { browserImage: IMAGE, teamTimezone: "Europe/Paris" },
      uid: 1000,
      gid: 1000,
      holds: { agentAwake: () => true, takenOver: () => false, requestOpen: () => false },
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
    });
    // The relay (Task 2.7) closes the agent's sockets when told; here a stand-in socket set.
    const relaySockets = new Set(["socket-1", "socket-2"]);
    m.onCut((id) => id === AGENT && relaySockets.clear());
    const states: BrowserState[] = [];
    m.onChange((id, s) => id === AGENT && states.push(s.state));

    await m.ensureAwake(AGENT, "agent");
    const controller = m.controller(AGENT);
    expect(controller).toBeInstanceOf(BrowserController);
    const drop = vi.fn();
    controller?.onDrop(drop);
    expect(cdp.connections).toBe(1);

    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    cdp.dropConnections();
    await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(1));
    expect(relaySockets.size).toBe(0);
    expect(m.controller(AGENT)).toBeUndefined();
    // The container is still running (the fake never exits it): unreachable once the 2 s check ends.
    await vi.advanceTimersByTimeAsync(2000);
    expect(m.state(AGENT)).toBe("unreachable");
    expect(states).toEqual(["starting", "awake", "unreachable"]);
    expect(logCalls.some((l) => l.args.includes("browser controller dropped"))).toBe(true);

    // No background retry loop (T15).
    const versionHits = cdp.versionHits;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cdp.connections).toBe(1);
    expect(cdp.versionHits).toBe(versionHits);
    expect(m.state(AGENT)).toBe("unreachable");
    vi.useRealTimers();

    // The next ensureAwake reattaches to the still-running container: no new container.
    const creates = docker.ops().filter((o) => o === "create").length;
    await m.ensureAwake(AGENT, "agent");
    expect(cdp.connections).toBe(2);
    expect(m.state(AGENT)).toBe("awake");
    expect(m.controller(AGENT)).toBeInstanceOf(BrowserController);
    expect(docker.ops().filter((o) => o === "create").length).toBe(creates);
    expect(
      cdp.calls.filter((c) => c.method === "Browser.setDownloadBehavior").map((c) => c.params),
    ).toEqual([
      { behavior: "allow", downloadPath: path.join(workdir, "downloads"), eventsEnabled: false },
      { behavior: "allow", downloadPath: path.join(workdir, "downloads"), eventsEnabled: false },
    ]);
    m.controller(AGENT)?.dispose();
  });
});
