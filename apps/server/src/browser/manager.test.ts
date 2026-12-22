import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { LABEL_SPEC_HASH } from "../runners/isolation/docker/container-spec.ts";
import { FakeConnection } from "../runners/testing/fake-runner.ts";
import type { RunnerBrowser } from "../runners/types.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import {
  type BrowserHolds,
  BrowserManager,
  BrowserStartError,
  type BrowserState,
} from "./manager.ts";
import { browserRunDir } from "./run-dir.ts";
import { DockerRunnerBrowser } from "./runner-browser.ts";
import { LABEL_BROWSER_OF } from "./spec.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser, loopback } from "./testing/fake-cdp.ts";
import {
  browserLabelsOf,
  folderStorage,
  profileOf,
  TEST_BROWSER_OWNER,
  TEST_HOST_BROWSERS,
  thisMachineBrowser,
} from "./testing/storage.ts";

const AGENT = "0123456789abcdef-agent";
const REF = "agent-ref1";
const IMAGE = "ghcr.io/usebrownie/brownie/browser:latest";
const NAME = profileOf(REF);
/** The same agent's browser labels of another server, and of a former runner of this one. */
const OTHER_SERVER = { ...TEST_BROWSER_OWNER, serverId: "00000000-0000-4000-8000-0000000000ff" };
const FORMER_RUNNER = { ...TEST_BROWSER_OWNER, runnerId: "00000000-0000-4000-8000-0000000000d1" };

let runRoot: string;
let workdir: string;
let docker: FakeDockerClient;
let cdp: FakeCdpBrowser;
let extraCdps: FakeCdpBrowser[];
/** The fake CDP the next `start` points the container's host port at. */
let current: FakeCdpBrowser;
/** Whether the container exits by itself on Browser.close (Chromium is its main process). */
let exitOnClose: boolean;
/** The token file's content at each start. */
let tokensAtStart: string[];
let held: { awake: Set<string>; taken: Set<string>; request: Set<string> };
let logCalls: { level: string; args: unknown[] }[];
let log: FastifyBaseLogger;

const holds: BrowserHolds = {
  agentAwake: (id) => held.awake.has(id),
  takenOver: (id) => held.taken.has(id),
  requestOpen: (id) => held.request.has(id),
};

const runDir = () => browserRunDir(runRoot, REF);
const tokenFile = () => path.join(runDir(), "token");

function manager(over: Partial<ConstructorParameters<typeof BrowserManager>[0]> = {}) {
  return new BrowserManager({
    runRoot,
    config: { browserImage: IMAGE, teamTimezone: "Europe/Paris" },
    uid: 1000,
    gid: 1000,
    holds,
    agentOf: async (id) =>
      id === AGENT
        ? {
            ref: REF,
            storage: folderStorage(workdir, profileOf(REF)),
            browser: { enabled: true },
            runner: thisMachineBrowser(docker),
          }
        : undefined,
    secrets: { valueOf: async () => undefined },
    log,
    ...over,
  });
}

const containerOf = () => docker.containers.get(NAME);
/** Chromium is the container's main process: Browser.close makes the container exit. */
const exitOnBrowserClose = (b: FakeCdpBrowser) =>
  b.onBrowserClose(() => {
    const c = containerOf();
    if (exitOnClose && c?.running) docker.exit(c.id);
  });
const count = (op: string) => docker.ops().filter((o) => o === op).length;

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-mgr-work-")));
  runRoot = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-mgr-run-")));
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
  cdp = await createFakeCdpBrowser();
  extraCdps = [];
  current = cdp;
  exitOnClose = true;
  tokensAtStart = [];
  docker.portFor = (c) => {
    const run = c.opts.HostConfig?.Mounts?.find((m) => m.Target === "/run/browser")?.Source;
    if (!run) throw new Error("no run dir mount");
    const token = readFileSync(path.join(run, "token"), "utf8");
    tokensAtStart.push(token);
    current.token = token;
    return current.port;
  };
  exitOnBrowserClose(cdp);
  held = { awake: new Set(), taken: new Set(), request: new Set() };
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
  for (const b of extraCdps) await b.close();
  await rm(runRoot, { recursive: true, force: true });
  await rm(workdir, { recursive: true, force: true });
});

async function anotherCdp() {
  const b = await createFakeCdpBrowser();
  extraCdps.push(b);
  exitOnBrowserClose(b);
  return b;
}

/** A browser container that exists before the manager looks (a previous run's). */
function seedContainer(o: { running: boolean; labels: Record<string, string> }) {
  docker.containers.set(NAME, {
    id: "seeded",
    name: NAME,
    running: o.running,
    labels: o.labels,
    opts: {
      name: NAME,
      HostConfig: {
        PortBindings: { "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }] },
        Mounts: [{ Type: "bind", Source: runDir(), Target: "/run/browser", ReadOnly: true }],
      },
    },
    ports: o.running ? { "9410/tcp": cdp.port } : {},
  });
}

describe("ensureAwake", () => {
  test("the first ensureAwake creates the network, the container and the downloads folder, starts it, polls /json/version and resolves the endpoint", async () => {
    cdp.ready = false;
    setTimeout(() => {
      cdp.ready = true;
    }, 200);
    const m = manager();
    const states: BrowserState[] = [];
    m.onChange((id, s) => id === AGENT && states.push(s.state));

    const ep = await m.ensureAwake(AGENT, "agent");

    expect(ep).toMatchObject({
      host: "127.0.0.1",
      port: cdp.port,
      token: readFileSync(tokenFile(), "utf8"),
      wsPath: `/devtools/browser/${cdp.browserId}`,
    });
    expect(docker.networks.get(TEST_HOST_BROWSERS)).toEqual({ iccOff: true });
    const ops = docker.ops();
    expect(ops.indexOf("ensureNetwork")).toBeLessThan(ops.indexOf("create"));
    expect(ops.indexOf("create")).toBeLessThan(ops.indexOf("start"));
    expect(ops.indexOf("start")).toBeLessThan(ops.indexOf("hostPort"));
    expect(containerOf()?.labels[LABEL_BROWSER_OF]).toBe(AGENT);
    expect(containerOf()?.running).toBe(true);
    expect(statSync(path.join(workdir, "downloads")).isDirectory()).toBe(true);
    expect(docker.volumes.has(profileOf(REF))).toBe(true);
    // Polled through the 502s until the forwarder answered (every 50 ms: a few times in 200 ms).
    expect(cdp.versionHits).toBeGreaterThan(1);
    expect(m.state(AGENT)).toBe("awake");
    expect(states).toEqual(["starting", "awake"]);
  });

  test("concurrent ensureAwake from the relay and a takeover start one container", async () => {
    cdp.ready = false; // both calls are in flight while the forwarder isn't up yet
    setTimeout(() => {
      cdp.ready = true;
    }, 150);
    const m = manager();

    const results = await Promise.allSettled([
      m.ensureAwake(AGENT, "agent"),
      m.ensureAwake(AGENT, "takeover"),
      (async () => {
        await new Promise((r) => setTimeout(r, 20));
        return m.ensureAwake(AGENT, "agent"); // a retry while starting
      })(),
    ]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    const [a, b, c] = results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(count("create")).toBe(1);
    expect(count("start")).toBe(1);
    expect(count("pull")).toBe(0);
    expect(docker.containers.size).toBe(1);
    // An awake browser answers without touching Docker again.
    const before = docker.calls.length;
    expect(await m.ensureAwake(AGENT, "takeover")).toEqual(a);
    expect(docker.calls.length).toBe(before);
  });

  test("ensureAwake on a stopped container starts it and reads the new host port", async () => {
    const m = manager();
    const first = await m.ensureAwake(AGENT, "agent");
    expect(await m.sleep(AGENT, "hibernated")).toBe(true);
    expect(containerOf()?.running).toBe(false);

    current = await anotherCdp(); // the next start publishes a different host port
    const second = await m.ensureAwake(AGENT, "agent");

    expect(second.port).toBe(current.port);
    expect(second.port).not.toBe(first.port);
    expect(second.wsPath).toBe(`/devtools/browser/${current.browserId}`);
    expect(count("create")).toBe(1);
    expect(count("start")).toBe(2);
    expect(count("hostPort")).toBe(2);
  });

  test("a container whose spec hash differs is recreated only while stopped", async () => {
    seedContainer({
      running: false,
      labels: { ...browserLabelsOf(AGENT), [LABEL_SPEC_HASH]: "old" },
    });
    const m = manager();

    await m.ensureAwake(AGENT, "agent");

    const removed = docker.calls.find((c) => c.op === "remove");
    expect(removed?.args[0]).toBe("seeded");
    expect(count("create")).toBe(1);
    expect(containerOf()?.id).not.toBe("seeded");
    expect(containerOf()?.labels[LABEL_SPEC_HASH]).not.toBe("old");
  });

  test("a running container whose spec hash differs is reused, with its own token", async () => {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile(), "the-running-token", { mode: 0o600 });
    cdp.token = "the-running-token";
    seedContainer({
      running: true,
      labels: { ...browserLabelsOf(AGENT), [LABEL_SPEC_HASH]: "old" },
    });
    const m = manager();

    const ep = await m.ensureAwake(AGENT, "agent");

    expect(ep).toMatchObject({
      port: cdp.port,
      token: "the-running-token",
      wsPath: `/devtools/browser/${cdp.browserId}`,
    });
    expect(count("remove")).toBe(0);
    expect(count("create")).toBe(0);
    expect(count("start")).toBe(0);
    expect(containerOf()?.id).toBe("seeded");
    expect(readFileSync(tokenFile(), "utf8")).toBe("the-running-token");
  });

  test.each([
    ["another agent's", { [LABEL_BROWSER_OF]: "someone-else" }],
    ["an unlabelled", {}],
  ])("%s container is never started: BrowserStartError foreign_container", async (_, labels) => {
    seedContainer({ running: false, labels });
    const m = manager();

    const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BrowserStartError);
    expect((err as BrowserStartError).code).toBe("foreign_container");
    for (const op of ["start", "create", "remove", "stop"]) expect(count(op)).toBe(0);
    expect(m.state(AGENT)).toBe("unreachable");
  });

  test("an 'agent' start slower than 4 s rejects start_timeout; a 'takeover' start keeps waiting while the image pulls and reports pulling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    docker.images.clear();
    let release!: () => void;
    docker.pullGate = new Promise<void>((r) => {
      release = r;
    });
    const m = manager();
    const changes: { state: BrowserState; pulling?: true }[] = [];
    m.onChange((_, s) => changes.push(s));

    let agentDone = false;
    const agent = m.ensureAwake(AGENT, "agent").finally(() => {
      agentDone = true;
    });
    agent.catch(() => {});
    let takeoverDone = false;
    const takeover = m.ensureAwake(AGENT, "takeover").finally(() => {
      takeoverDone = true;
    });

    await vi.advanceTimersByTimeAsync(3990);
    expect(agentDone).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    const err = await agent.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserStartError);
    expect((err as BrowserStartError).code).toBe("start_timeout");

    await vi.advanceTimersByTimeAsync(30_000); // a slow registry
    expect(takeoverDone).toBe(false);
    expect(m.state(AGENT)).toBe("starting");
    expect(changes).toContainEqual({ state: "starting", pulling: true });

    release();
    const ep = await takeover;
    expect(ep.port).toBe(cdp.port);
    expect(count("pull")).toBe(1);
    expect(count("create")).toBe(1);
    expect(containerOf()?.opts.Image).toBe("sha256:pulled");
    expect(m.state(AGENT)).toBe("awake");
    // The agent's retry after the pull connects at once.
    expect(await m.ensureAwake(AGENT, "agent")).toEqual(ep);
  });

  test.each([
    ["root", { uid: 0 }, []],
    ["rootless", {}, ["info"]],
  ] as const)(
    "an unsupported setup (%s) never touches Docker and reports state unsupported with the reason",
    async (reason, over, ops) => {
      if (reason === "rootless") docker.rootless = true;
      const m = manager(over as Partial<ConstructorParameters<typeof BrowserManager>[0]>);
      const changes: unknown[] = [];
      m.onChange((_, s) => changes.push(s));

      const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

      expect((err as BrowserStartError).code).toBe("unsupported");
      expect(docker.ops()).toEqual(ops);
      expect(m.state(AGENT)).toBe("unsupported");
      expect(changes.at(-1)).toEqual({ state: "unsupported", reason });
    },
  );
});

describe("the browser on the agent's runner (runners spec §11)", () => {
  /** A Docker runner's browser: on the owner's own network, its forwarder reached through `connection`. */
  const dockerRunner = (connection: FakeConnection, publish = false): RunnerBrowser =>
    new DockerRunnerBrowser({
      connection,
      publish,
      identity: async () => TEST_BROWSER_OWNER,
      hold: async (owner, _signal, start) => start(`tl-test-net-${owner.ownerRef}`),
      release: async () => {},
    });
  const onRunner = (runner: RunnerBrowser) =>
    manager({
      agentOf: async (id) =>
        id === AGENT
          ? {
              ref: REF,
              storage: folderStorage(workdir, profileOf(REF)),
              browser: { enabled: true },
              runner,
            }
          : undefined,
    });
  /** A connection whose every TCP stream reaches the fake forwarder, wherever it was asked to go. */
  const toForwarder = () =>
    new FakeConnection({ docker, connectTcp: async () => loopback(cdp.port) });

  test("an agent's browser sits on the agent's own network with no published port", async () => {
    const connection = toForwarder();
    const m = onRunner(dockerRunner(connection));

    const ep = await m.ensureAwake(AGENT, "agent");

    const c = containerOf();
    expect(c?.opts.HostConfig?.NetworkMode).toBe("tl-test-net-owner-ref");
    expect(c?.opts.HostConfig?.PortBindings).toBeUndefined();
    expect(count("hostPort")).toBe(0);
    // Its address on the agent's network, as the runner's machine sees it.
    const ip = c?.networks?.["tl-test-net-owner-ref"];
    expect(ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(ep).toMatchObject({ host: ip, port: 9410 });
  });

  test("the viewport stream reaches the forwarder through the runner connection", async () => {
    const connection = toForwarder();
    const m = onRunner(dockerRunner(connection));

    await m.ensureAwake(AGENT, "agent");
    const controller = m.controller(AGENT);
    if (!controller) throw new Error("no controller");
    const frames: unknown[] = [];
    controller.cdp.on("Page.screencastFrame", (p) => void frames.push(p));
    cdp.emit("Page.screencastFrame", { data: "frame-1", sessionId: 1 });

    await vi.waitFor(() => expect(frames).toEqual([{ data: "frame-1", sessionId: 1 }]));
    // Every stream, the polls and the WebSocket alike, went through the runner's Connection to the container's 9410.
    const ip = containerOf()?.networks?.["tl-test-net-owner-ref"];
    expect(connection.tcp.length).toBeGreaterThan(1);
    expect(new Set(connection.tcp.map((t) => `${t.host}:${t.port}`))).toEqual(
      new Set([`${ip}:9410`]),
    );
    expect(cdp.connections).toBe(1);
  });

  test("a Host runner on this machine keeps today's browser container", async () => {
    const m = manager(); // this machine's Host runner's browser

    const ep = await m.ensureAwake(AGENT, "agent");

    const c = containerOf();
    expect(docker.networks.get(TEST_HOST_BROWSERS)).toEqual({ iccOff: true });
    expect(c?.opts.HostConfig?.NetworkMode).toBe(TEST_HOST_BROWSERS);
    expect(c?.opts.HostConfig?.PortBindings).toEqual({
      "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }],
    });
    // The drive folder read-only at its own path, the downloads read-write.
    const mounts = c?.opts.HostConfig?.Mounts?.filter((x) => x.Type === "bind");
    expect(mounts).toContainEqual({
      Type: "bind",
      Source: workdir,
      Target: workdir,
      ReadOnly: true,
    });
    expect(mounts).toContainEqual({
      Type: "bind",
      Source: path.join(workdir, "downloads"),
      Target: path.join(workdir, "downloads"),
      ReadOnly: false,
    });
    // The server connects to the published port on 127.0.0.1.
    expect(ep).toMatchObject({ host: "127.0.0.1", port: c?.ports?.["9410/tcp"] });
  });

  /** Another runner's Docker, with the browser image, whose started browsers are the fake forwarder. */
  const runnerDocker = () => {
    const d = new FakeDockerClient();
    d.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
    d.portFor = docker.portFor;
    // Chromium is the container's main process: Browser.close makes it exit, on this Docker.
    cdp.onBrowserClose(() => {
      const c = d.containers.get(NAME);
      if (c?.running) d.exit(c.id);
    });
    return d;
  };
  const homeVolumes = {
    kind: "volumes" as const,
    home: "tl-test-home-r",
    downloads: "tl-test-dl-r",
  };

  test("an agent's browser and its volumes are created on its runner's Docker, not the server's", async () => {
    const theirs = runnerDocker();
    const m = manager({
      agentOf: async (id) =>
        id === AGENT
          ? {
              ref: REF,
              storage: { ...folderStorage(workdir, profileOf(REF)), files: homeVolumes },
              browser: { enabled: true },
              runner: thisMachineBrowser(theirs),
            }
          : undefined,
    });

    await m.ensureAwake(AGENT, "agent");

    expect(theirs.containers.get(NAME)?.running).toBe(true);
    expect([...theirs.volumes.keys()].sort()).toEqual(
      [profileOf(REF), homeVolumes.home, homeVolumes.downloads].sort(),
    );
    // The server's own Docker is never asked.
    expect(docker.calls).toEqual([]);
    await m.sleep(AGENT, "hibernated");
    expect(theirs.containers.get(NAME)?.running).toBe(false);
    expect(docker.calls).toEqual([]);
  });

  test("a terminated agent's profile volume is deleted on its runner", async () => {
    const theirs = runnerDocker();
    const m = manager({
      agentOf: async (id) =>
        id === AGENT
          ? {
              ref: REF,
              storage: folderStorage(workdir, profileOf(REF)),
              browser: { enabled: true },
              runner: thisMachineBrowser(theirs),
            }
          : undefined,
    });
    await m.ensureAwake(AGENT, "agent");
    await m.remove(AGENT, "ended");
    // A volume of the same agent on another daemon (the server's) isn't this runner's to delete.
    docker.volumes.set(profileOf(REF), browserLabelsOf(AGENT));

    await m.deleteProfile(AGENT);

    expect(theirs.volumes.has(profileOf(REF))).toBe(false);
    expect(theirs.containers.size).toBe(0);
    expect(docker.volumes.has(profileOf(REF))).toBe(true);
  });

  test("a runner whose Isolation has no browser reports unsupported and never touches Docker", async () => {
    const m = manager({
      agentOf: async () => ({
        ref: REF,
        storage: folderStorage(workdir, profileOf(REF)),
        browser: { enabled: true },
        runner: undefined,
      }),
    });

    const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

    expect((err as BrowserStartError).code).toBe("unsupported");
    expect(m.state(AGENT)).toBe("unsupported");
    expect(docker.calls).toEqual([]);
  });
});

describe("sleep, reevaluate, remove", () => {
  test("sleep sends Browser.close and the container exits", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");

    expect(await m.sleep(AGENT, "hibernated")).toBe(true);

    expect(cdp.calls.map((c) => c.method)).toContain("Browser.close");
    const wait = docker.calls.find((c) => c.op === "wait");
    expect(wait?.args[1]).toBe(5000);
    expect(count("stop")).toBe(0);
    expect(containerOf()?.running).toBe(false);
    expect(m.state(AGENT)).toBe("sleeping");
    expect(logCalls.filter((l) => l.args.includes("browser_close_forced"))).toEqual([]);
  });

  test("with no exit in 5 s it runs docker stop and logs browser_close_forced with the agent id only", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    exitOnClose = false; // Chromium hangs on close

    const slept = m.sleep(AGENT, "hibernated");
    await vi.advanceTimersByTimeAsync(4990);
    expect(count("stop")).toBe(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(await slept).toBe(true);

    const stop = docker.calls.find((c) => c.op === "stop");
    expect(stop?.args).toEqual([containerOf()?.id, 10]);
    const forced = logCalls.filter((l) => l.args.includes("browser_close_forced"));
    expect(forced).toEqual([{ level: "warn", args: [{ agent: AGENT }, "browser_close_forced"] }]);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test("sleep on a sleeping browser is a no-op", async () => {
    const m = manager();
    expect(await m.sleep(AGENT, "hibernated")).toBe(true);
    expect(docker.ops().filter((o) => o !== "listByLabel")).toEqual([]);
  });

  test("reevaluate sleeps when no hold remains", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");

    await m.reevaluate(AGENT);

    expect(cdp.calls.map((c) => c.method)).toContain("Browser.close");
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test.each([
    ["the agent is awake", "awake"],
    ["takenOver", "taken"],
    ["requestOpen", "request"],
  ] as const)("reevaluate keeps it awake while %s, and sleep is refused", async (_, hold) => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    held[hold].add(AGENT);

    await m.reevaluate(AGENT);
    expect(await m.sleep(AGENT, "takeover_ended")).toBe(false);

    expect(cdp.calls.map((c) => c.method)).not.toContain("Browser.close");
    expect(containerOf()?.running).toBe(true);
    expect(m.state(AGENT)).toBe("awake");

    held[hold].delete(AGENT);
    await m.reevaluate(AGENT);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test("a sleep that arrives during a start closes the browser after it, never in the middle", async () => {
    cdp.ready = false;
    setTimeout(() => {
      cdp.ready = true;
    }, 100);
    const m = manager();
    const start = m.ensureAwake(AGENT, "takeover");
    await new Promise((r) => setTimeout(r, 20));
    const slept = m.sleep(AGENT, "takeover_ended");

    await start;
    expect(await slept).toBe(true);
    const ops = docker.ops();
    expect(ops.lastIndexOf("hostPort")).toBeLessThan(ops.indexOf("wait"));
    expect(containerOf()?.running).toBe(false);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test("a Docker agent's browser starts as the agent's uid with its home, downloads and profile volumes created and labelled", async () => {
    const files = { kind: "volumes" as const, home: "tl-test-home-r", downloads: "tl-test-dl-r" };
    const m = manager({
      agentOf: async (id) =>
        id === AGENT
          ? {
              ref: REF,
              storage: { ...folderStorage(workdir, profileOf(REF)), files },
              browser: { enabled: true },
              runner: thisMachineBrowser(docker),
            }
          : undefined,
    });

    await m.ensureAwake(AGENT, "agent");

    const labels = {
      "io.brownie.server": "00000000-0000-4000-8000-000000000000",
      "io.brownie.workload-of": "owner-1",
    };
    expect([...docker.volumes.entries()].sort()).toEqual(
      [
        [profileOf(REF), { ...labels, ...browserLabelsOf(AGENT) }],
        [files.home, labels],
        [files.downloads, labels],
      ].sort(),
    );
    expect(containerOf()?.opts.User).toBe("1000:1000");
    // Nothing of the browser's storage is a folder on the server's disk.
    expect(existsSync(path.join(workdir, "downloads"))).toBe(false);
  });

  test("a run-state root that is a link fails the start, and no token is written through it", async () => {
    const target = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-mgr-other-")));
    const link = path.join(workdir, "run-link");
    symlinkSync(target, link);
    const m = manager({ runRoot: link });

    const err = await m.ensureAwake(AGENT, "agent").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BrowserStartError);
    expect(readdirSync(target)).toEqual([]);
    expect(docker.containers.size).toBe(0);
    await rm(target, { recursive: true, force: true });
  });

  test("a removed agent's browser profile volume is deleted, after its container", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    await m.remove(AGENT, "ended");
    expect(docker.volumes.has(profileOf(REF))).toBe(true);

    await m.deleteProfile(AGENT);

    expect(docker.volumes.has(profileOf(REF))).toBe(false);
    expect(docker.containers.size).toBe(0);
  });

  test("remove closes gracefully, removes the container and leaves the profile volume", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    held.awake.add(AGENT); // remove doesn't ask the holds

    await m.remove(AGENT, "ended");

    expect(cdp.calls.map((c) => c.method)).toContain("Browser.close");
    const ops = docker.ops();
    expect(ops.indexOf("wait")).toBeLessThan(ops.indexOf("remove"));
    expect(docker.containers.size).toBe(0);
    expect(docker.volumes.has(profileOf(REF))).toBe(true);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test("remove of a stopped container skips the close; setting_off reports off", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    await m.sleep(AGENT, "hibernated");
    const closes = cdp.calls.filter((c) => c.method === "Browser.close").length;

    await m.remove(AGENT, "setting_off");

    expect(cdp.calls.filter((c) => c.method === "Browser.close").length).toBe(closes);
    expect(count("wait")).toBe(1); // the sleep's only
    expect(docker.containers.size).toBe(0);
    expect(m.state(AGENT)).toBe("off");
  });

  test("settingOn turns an off left by a remove into sleeping, after the remove; anything else stays", async () => {
    const m = manager();
    const states: string[] = [];
    m.onChange((_id, c) => void states.push(c.state));
    await m.ensureAwake(AGENT, "agent");
    states.length = 0;
    // Asked while the remove runs: it applies after it, in call order.
    const removed = m.remove(AGENT, "setting_off");
    const on = m.settingOn(AGENT);
    await Promise.all([removed, on]);
    expect(states).toEqual(["off", "sleeping"]);
    expect(m.state(AGENT)).toBe("sleeping");
    await m.ensureAwake(AGENT, "agent");
    await m.settingOn(AGENT);
    expect(m.state(AGENT)).toBe("awake");
  });

  test.each([
    ["remove", (m: BrowserManager) => m.remove(AGENT, "ended")],
    ["sleep(shutdown)", (m: BrowserManager) => m.sleep(AGENT, "shutdown")],
  ] as const)(
    "%s during a pull that never finishes aborts the start and completes",
    async (_, op) => {
      docker.images.clear();
      let release!: () => void;
      docker.pullGate = new Promise<void>((r) => {
        release = r;
      });
      const m = manager();
      const start = m.ensureAwake(AGENT, "takeover");
      start.catch(() => {});
      await vi.waitFor(() => expect(count("pull")).toBe(1));

      await op(m);

      expect(docker.pullSignals[0]?.aborted).toBe(true);
      const err = await start.catch((e: unknown) => e);
      expect((err as BrowserStartError).code).toBe("start_failed");
      expect(m.state(AGENT)).toBe("sleeping");
      // The pull finishing late doesn't carry the aborted start on.
      release();
      await new Promise((r) => setTimeout(r, 20));
      expect(count("create")).toBe(0);
      expect(count("start")).toBe(0);
    },
  );

  test.each([
    ["remove", (m: BrowserManager) => m.remove(AGENT, "ended")],
    ["sleep(shutdown)", (m: BrowserManager) => m.sleep(AGENT, "shutdown")],
  ] as const)(
    "%s while the start looks for its container never lets it create one",
    async (_, op) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const find = docker.findContainer.bind(docker);
      docker.findContainer = async (name) => {
        const found = await find(name);
        await gate;
        return found;
      };
      const m = manager();
      const start = m.ensureAwake(AGENT, "takeover");
      start.catch(() => {});
      await vi.waitFor(() => expect(count("findContainer")).toBe(1));

      await op(m);
      release();
      await start.catch(() => {});
      await new Promise((r) => setTimeout(r, 20));

      expect(count("create")).toBe(0);
      expect(count("start")).toBe(0);
      expect(docker.containers.size).toBe(0);
    },
  );

  test("a forwarder that accepts but never upgrades the WebSocket fails the start within the bound", async () => {
    const sockets = new Set<Duplex>();
    const hang = http.createServer((req, res) => {
      if (req.url === "/json/version")
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" }));
      else res.writeHead(404).end();
    });
    hang.on("upgrade", (_req, socket) => void sockets.add(socket)); // never answers
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const port = (hang.address() as AddressInfo).port;
    docker.portFor = () => port;
    try {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ["setTimeout", "clearTimeout", "Date"],
      });
      const m = manager();
      let done = false;
      const start = m.ensureAwake(AGENT, "takeover").finally(() => {
        done = true;
      });
      start.catch(() => {});
      // The attach is under way once the forwarder holds its upgrade: its bound counts from there.
      await vi.waitFor(() => expect(sockets.size).toBe(1));
      await vi.advanceTimersByTimeAsync(9000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1100);
      const err = await start.catch((e: unknown) => e);
      expect((err as BrowserStartError).code).toBe("start_failed");
      expect(m.state(AGENT)).toBe("unreachable");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => hang.close(r));
    }
  });

  test("after a restart, a running browser kept for an open request sleeps once the request resolves", async () => {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile(), "the-running-token", { mode: 0o600 });
    cdp.token = "the-running-token";
    seedContainer({ running: true, labels: browserLabelsOf(AGENT) });
    const m = manager(); // a new manager: it has never seen the agent
    held.request.add(AGENT);
    await m.reevaluate(AGENT);
    expect(containerOf()?.running).toBe(true);

    held.request.delete(AGENT);
    await m.reevaluate(AGENT);

    expect(cdp.calls.map((c) => c.method)).toContain("Browser.close");
    expect(containerOf()?.running).toBe(false);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test("after a restart, the close's one-off connection runs no brand setup: a hanging setAutoAttach can't force a stop", async () => {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile(), "the-running-token", { mode: 0o600 });
    cdp.token = "the-running-token";
    cdp.neverAnswer("Target.setAutoAttach");
    seedContainer({ running: true, labels: browserLabelsOf(AGENT) });
    const m = manager();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });

    const slept = m.sleep(AGENT, "hibernated");
    await vi.advanceTimersByTimeAsync(100);

    expect(await slept).toBe(true);
    // Only the lookup of the WebSocket path, never the brand's.
    expect(cdp.versionHits).toBe(1);
    expect(cdp.calls.map((c) => c.method)).toEqual(["Browser.close"]);
    expect(count("stop")).toBe(0);
    expect(containerOf()?.running).toBe(false);
  });

  test("an ensureAwake that arrives while a sleep is closing starts fresh instead of returning the dying endpoint", async () => {
    const m = manager();
    const first = await m.ensureAwake(AGENT, "agent");
    current = await anotherCdp();
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const list = docker.listByLabel.bind(docker);
    docker.listByLabel = async (label) => {
      await gate;
      return list(label);
    };
    const slept = m.sleep(AGENT, "hibernated");
    await new Promise((r) => setTimeout(r, 10)); // the sleep passed its hold check

    const again = m.ensureAwake(AGENT, "takeover");
    open();

    expect(await slept).toBe(true);
    const ep = await again;
    expect(ep.port).toBe(current.port);
    expect(ep.port).not.toBe(first.port);
    expect(count("start")).toBe(2);
    expect(m.state(AGENT)).toBe("awake");
  });

  test("a Docker daemon that never answers fails remove after its bound, and the agent's chain isn't stuck", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const list = docker.listByLabel.bind(docker);
    docker.listByLabel = () => new Promise(() => {}); // a stuck daemon
    let outcome: unknown = "pending";
    m.remove(AGENT, "ended").then(
      () => (outcome = "removed"),
      (err: unknown) => (outcome = err),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/Docker didn't answer/);
    docker.listByLabel = list;
    await m.remove(AGENT, "ended"); // the next call in the agent's chain runs
    expect(containerOf()).toBeUndefined();
  });

  test("remove still removes the container when the graceful close's stop throws", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    exitOnClose = false;
    docker.stopError = new Error("daemon hiccup");

    const removed = m.remove(AGENT, "ended");
    removed.catch(() => {});
    await vi.advanceTimersByTimeAsync(5100);
    await removed.catch(() => {});

    expect(count("remove")).toBe(1);
    expect(docker.containers.size).toBe(0);
  });

  test("remove never touches another agent's container", async () => {
    seedContainer({ running: true, labels: { [LABEL_BROWSER_OF]: "someone-else" } });
    const m = manager();

    await m.remove(AGENT, "ended");

    expect(docker.containers.get(NAME)?.running).toBe(true);
    expect(count("remove")).toBe(0);
    expect(count("stop")).toBe(0);
  });

  test.each([
    ["another server's browser is never touched", OTHER_SERVER],
    ["a former runner's browser of the same name is never touched", FORMER_RUNNER],
  ])("%s: remove and deleteProfile leave its container and profile", async (_, owner) => {
    seedContainer({ running: true, labels: browserLabelsOf(AGENT, owner) });
    docker.volumes.set(NAME, browserLabelsOf(AGENT, owner));
    const m = manager();

    await m.remove(AGENT, "ended");
    await m.deleteProfile(AGENT);

    expect(docker.containers.get(NAME)?.running).toBe(true);
    expect(docker.volumes.get(NAME)).toEqual(browserLabelsOf(AGENT, owner));
    for (const op of ["remove", "stop", "volumeRemove"]) expect(count(op)).toBe(0);
  });

  test("a start finds a stopped browser of a former runner under its name: made again with this runner's labels", async () => {
    seedContainer({ running: false, labels: browserLabelsOf(AGENT, FORMER_RUNNER) });
    const m = manager();

    await m.ensureAwake(AGENT, "agent");

    expect(docker.calls.find((c) => c.op === "remove")?.args[0]).toBe("seeded");
    expect(containerOf()?.id).not.toBe("seeded");
    expect(containerOf()?.labels).toMatchObject(browserLabelsOf(AGENT));
  });

  test.each([
    ["a running browser of a former runner", true, FORMER_RUNNER],
    ["another server's stopped browser", false, OTHER_SERVER],
  ])("%s under its name is never taken over: foreign_container", async (_, running, owner) => {
    seedContainer({ running, labels: browserLabelsOf(AGENT, owner) });
    const m = manager();

    const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

    expect((err as BrowserStartError).code).toBe("foreign_container");
    for (const op of ["start", "create", "remove", "stop"]) expect(count(op)).toBe(0);
  });
});

describe("a dropped controller", () => {
  const fake = () =>
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });

  test("closes the relay sockets, and with the container exited reads sleeping and logs browser_exited", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    const states: BrowserState[] = [];
    m.onChange((id, s) => id === AGENT && states.push(s.state));
    const closed: string[] = [];
    m.onCut((id) => void closed.push(id));

    cdp.dropConnections(); // the agent closed its last tab: Chromium quits...
    await vi.waitFor(() => expect(closed).toEqual([AGENT]));
    expect(m.controller(AGENT)).toBeUndefined();
    const id = containerOf()?.id ?? "";
    docker.exit(id); // ...and the container exits

    await vi.waitFor(() => expect(m.state(AGENT)).toBe("sleeping"));
    expect(states).toEqual(["sleeping"]);
    expect(docker.calls.find((c) => c.op === "wait")?.args).toEqual([id, 2000]);
    expect(m.isCut(AGENT)).toBe(false);
    expect(logCalls).toContainEqual({ level: "info", args: [{ agent: AGENT }, "browser_exited"] });
  });

  test("with the container still running after 2 s it reads unreachable, and the next ensureAwake reattaches", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    fake();
    const closed: string[] = [];
    m.onCut((id) => void closed.push(id));

    cdp.dropConnections();
    await vi.waitFor(() => expect(closed).toEqual([AGENT]));
    await vi.advanceTimersByTimeAsync(1900);
    expect(m.state(AGENT)).toBe("awake"); // not decided yet; its controller is gone
    await vi.advanceTimersByTimeAsync(200);
    expect(m.state(AGENT)).toBe("unreachable");
    expect(containerOf()?.running).toBe(true);

    await m.ensureAwake(AGENT, "agent");
    expect(m.state(AGENT)).toBe("awake");
    expect(count("create")).toBe(1);
  });

  test("a start during the check keeps its state: a late timeout never overwrites awake", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    fake();

    cdp.dropConnections();
    await vi.waitFor(() => expect(m.controller(AGENT)).toBeUndefined());
    await m.ensureAwake(AGENT, "agent"); // reattaches to the running container
    await vi.advanceTimersByTimeAsync(2100);

    expect(m.state(AGENT)).toBe("awake");
    expect(m.controller(AGENT)).toBeDefined();
  });

  test("a sleep refused by a hold during the check doesn't stop the drop's state", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    held.awake.add(AGENT);
    fake();

    cdp.dropConnections();
    await vi.waitFor(() => expect(m.controller(AGENT)).toBeUndefined());
    expect(await m.sleep(AGENT, "takeover_ended")).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);

    expect(m.state(AGENT)).toBe("unreachable");
  });

  test("a remove during the check keeps its state: the drop's exit never reads sleeping over it", async () => {
    const m = manager();
    await m.ensureAwake(AGENT, "agent");
    const states: BrowserState[] = [];
    m.onChange((id, s) => id === AGENT && states.push(s.state));

    cdp.dropConnections();
    await vi.waitFor(() => expect(m.controller(AGENT)).toBeUndefined());
    // The remove's graceful close makes the container exit, which also ends the drop's wait.
    await m.remove(AGENT, "setting_off");
    await new Promise((r) => setTimeout(r, 20));

    expect(states).toEqual(["off"]);
    expect(m.state(AGENT)).toBe("off");
  });

  test.each([
    ["remove", (m: BrowserManager) => m.remove(AGENT, "ended")],
    ["sleep", (m: BrowserManager) => m.sleep(AGENT, "shutdown").then(() => {})],
  ])(
    "a drop landing during a %s's container lookup never reads unreachable mid-close",
    async (_, close) => {
      // Its own log: an earlier test's late drop check can't reach it.
      const warned: unknown[] = [];
      const m = manager({
        log: {
          ...log,
          warn: (_o: unknown, msg: unknown) => void warned.push(msg),
        } as FastifyBaseLogger,
      });
      await m.ensureAwake(AGENT, "agent");
      exitOnClose = false; // the close takes its full 5 s, past the drop's 2 s check
      fake();
      const states: BrowserState[] = [];
      m.onChange((id, s) => id === AGENT && states.push(s.state));
      // The drop arrives while the close is listing the agent's containers: after its epoch bump.
      const list = docker.listByLabel.bind(docker);
      let dropped = false;
      docker.listByLabel = async (label: string) => {
        if (!dropped) {
          dropped = true;
          cdp.dropConnections();
          await vi.waitFor(() => expect(m.controller(AGENT)).toBeUndefined());
        }
        return list(label);
      };

      let finished = false;
      const done = close(m).finally(() => {
        finished = true;
      });
      // The close's own connection is real I/O: time moves on until the close (its full 5 s) is over.
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(finished).toBe(true);
      });
      await done;
      await vi.advanceTimersByTimeAsync(3000);

      expect(states).toEqual(["sleeping"]);
      expect(m.state(AGENT)).toBe("sleeping");
      expect(warned).not.toContain("browser controller dropped");
    },
  );
});

describe("the forwarder token", () => {
  test("the forwarder token file is rewritten (0600) before every start and never logged", async () => {
    const m = manager();
    const first = await m.ensureAwake(AGENT, "agent");
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(statSync(runDir()).mode & 0o777).toBe(0o700);
    await m.sleep(AGENT, "hibernated");

    const second = await m.ensureAwake(AGENT, "agent");

    // What the container read at each start is the token the endpoint carries, new every start.
    expect(tokensAtStart).toEqual([first.token, second.token]);
    expect(second.token).not.toBe(first.token);
    expect(Buffer.from(first.token, "base64url")).toHaveLength(32);
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    const logged = JSON.stringify(logCalls);
    expect(logged).not.toContain(first.token);
    expect(logged).not.toContain(second.token);
  });
});

describe("the proxy (spec §10)", () => {
  const PW = "s3:cr#t-pw";
  const proxyFile = () => path.join(runDir(), "proxy.conf");
  type Proxy = {
    scheme: "http" | "socks5";
    host: string;
    port: number;
    username?: string;
    password?: string;
  };
  let proxy: Proxy | undefined;
  let secretValues: Map<string, string>;
  let problems: [string, string][];
  /** False: the agent can't be read any more. */
  let readable: boolean;
  const proxied = (over: Partial<ConstructorParameters<typeof BrowserManager>[0]> = {}) =>
    manager({
      agentOf: async (id) =>
        id === AGENT && readable
          ? {
              ref: REF,
              storage: folderStorage(workdir, profileOf(REF)),
              browser: { enabled: true, ...(proxy ? { proxy } : {}) },
              runner: thisMachineBrowser(docker),
            }
          : undefined,
      secrets: { valueOf: async (k) => secretValues.get(k) },
      onStartProblem: (id, problem) => void problems.push([id, problem]),
      ...over,
    });
  beforeEach(() => {
    proxy = {
      scheme: "socks5",
      host: "p.example.com",
      port: 1080,
      username: "alice",
      password: "proxy-pw",
    };
    secretValues = new Map([["proxy-pw", PW]]);
    problems = [];
    readable = true;
  });

  test("a start keeps its token and proxy.conf in the server's run folder (0700), and a remove deletes them", async () => {
    const m = proxied();
    await m.ensureAwake(AGENT, "agent");

    const mount = containerOf()?.opts.HostConfig?.Mounts?.find((x) => x.Target === "/run/browser");
    expect(mount?.Source).toBe(path.join(runRoot, REF));
    expect(readdirSync(runDir()).sort()).toEqual(["proxy.conf", "token"]);
    expect(statSync(runDir()).mode & 0o777).toBe(0o700);
    // Nothing of it lands in the agent's folder: only its downloads folder is there.
    expect(readdirSync(workdir)).toEqual(["downloads"]);

    await m.remove(AGENT, "ended");
    expect(existsSync(runDir())).toBe(false);
  });

  test("proxy.conf is 0600 and the password appears in no log line and in no container env or Cmd", async () => {
    const m = proxied();
    await m.ensureAwake(AGENT, "agent");

    expect(readFileSync(proxyFile(), "utf8")).toContain(
      `upstream socks5 alice:${PW}@p.example.com:1080`,
    );
    expect(statSync(proxyFile()).mode & 0o777).toBe(0o600);
    const opts = containerOf()?.opts;
    expect(opts?.Env).toContain("BROWSER_PROXY=1");
    expect(JSON.stringify(opts)).not.toContain(PW);
    expect(opts?.Cmd).toBeUndefined();
    expect(JSON.stringify(docker.calls)).not.toContain(PW);
    await m.sleep(AGENT, "hibernated");
    expect(JSON.stringify(logCalls)).not.toContain(PW);
    expect(JSON.stringify(logCalls)).not.toContain("proxy-pw");
  });

  test.each(["setting_off", "ended"] as const)(
    "a remove (%s) deletes proxy.conf: no password left on disk",
    async (why) => {
      const m = proxied();
      await m.ensureAwake(AGENT, "agent");
      expect(existsSync(proxyFile())).toBe(true);
      await m.remove(AGENT, why);
      expect(existsSync(proxyFile())).toBe(false);
    },
  );

  test("a remove whose agent can't be read any more still removes the container, on the runner it started on", async () => {
    const m = proxied();
    await m.ensureAwake(AGENT, "agent");
    readable = false;
    await m.remove(AGENT, "ended");
    expect(containerOf()).toBeUndefined();
  });

  test("no proxy: no BROWSER_PROXY, and a stale proxy.conf is removed before the start", async () => {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    writeFileSync(proxyFile(), "old", { mode: 0o600 });
    proxy = undefined;
    await proxied().ensureAwake(AGENT, "agent");
    expect(existsSync(proxyFile())).toBe(false);
    expect(containerOf()?.opts.Env).not.toContain("BROWSER_PROXY=1");
  });

  test.each([
    ["a value with @", "bad@pw", "proxy_password_refused"],
    ["a missing secret", undefined, "proxy_secret_missing"],
  ] as const)(
    "a secret rotated to %s: the start fails start_failed with no container and no proxy.conf, and reports the problem",
    async (_, value, problem) => {
      if (value === undefined) secretValues.clear();
      else secretValues.set("proxy-pw", value);
      const m = proxied();

      const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BrowserStartError);
      expect((err as BrowserStartError).code).toBe("start_failed");
      expect(m.state(AGENT)).toBe("unreachable");
      expect(count("create")).toBe(0);
      expect(existsSync(proxyFile())).toBe(false);
      expect(problems).toEqual([[AGENT, problem]]);
      if (value) expect(JSON.stringify(logCalls)).not.toContain(value);
    },
  );

  test("the proxy's type changing recreates the stopped container; a new host or password only rewrites proxy.conf", async () => {
    const m = proxied();
    await m.ensureAwake(AGENT, "agent");
    await m.sleep(AGENT, "hibernated");
    proxy = { scheme: "socks5", host: "q.example.com", port: 1081 };
    await m.ensureAwake(AGENT, "agent");
    expect(count("create")).toBe(1);
    expect(readFileSync(proxyFile(), "utf8")).toContain("upstream socks5 q.example.com:1081");
    await m.sleep(AGENT, "hibernated");

    proxy = { scheme: "http", host: "q.example.com", port: 3128 };
    await m.ensureAwake(AGENT, "agent");
    expect(count("remove")).toBe(1);
    expect(count("create")).toBe(2);
  });

  test("a config sleep (a proxy change at the restart) ignores the agent's own hold, never a takeover's or a request's", async () => {
    const m = proxied();
    await m.ensureAwake(AGENT, "agent");
    held.awake.add(AGENT); // the restarted process is already starting
    held.taken.add(AGENT);
    expect(await m.sleep(AGENT, "config")).toBe(false);
    held.taken.delete(AGENT);
    held.request.add(AGENT);
    expect(await m.sleep(AGENT, "config")).toBe(false);
    held.request.delete(AGENT);
    expect(await m.sleep(AGENT, "config")).toBe(true);
    expect(m.state(AGENT)).toBe("sleeping");
  });

  test.each([
    ["a takeover", "taken"],
    ["an open request", "request"],
  ] as const)(
    "a proxy change refused by %s applies when it ends: the browser sleeps and the next start uses the new proxy.conf",
    async (_, hold) => {
      const m = proxied();
      await m.ensureAwake(AGENT, "takeover");
      held[hold].add(AGENT);
      held.awake.add(AGENT); // the restarted process runs on
      proxy = { scheme: "socks5", host: "q.example.com", port: 1081 };
      expect(await m.sleep(AGENT, "config")).toBe(false);
      // Still held: a reevaluate changes nothing.
      await m.reevaluate(AGENT);
      expect(m.state(AGENT)).toBe("awake");

      held[hold].delete(AGENT);
      await m.reevaluate(AGENT); // the takeover ended or the request resolved
      expect(m.state(AGENT)).toBe("sleeping");
      expect(containerOf()?.running).toBe(false);

      await m.ensureAwake(AGENT, "agent");
      expect(readFileSync(proxyFile(), "utf8")).toContain("upstream socks5 q.example.com:1081");
      // Applied once: a later reevaluate with the agent awake keeps the browser.
      await m.reevaluate(AGENT);
      expect(m.state(AGENT)).toBe("awake");
    },
  );

  test.each([
    ["a sleep", (m: BrowserManager) => m.sleep(AGENT, "shutdown").then(() => {})],
    ["a remove", (m: BrowserManager) => m.remove(AGENT, "ended")],
  ])("%s forgets a refused proxy change", async (_, clear) => {
    const m = proxied();
    await m.ensureAwake(AGENT, "takeover");
    held.taken.add(AGENT);
    held.awake.add(AGENT);
    expect(await m.sleep(AGENT, "config")).toBe(false);
    await clear(m);
    await m.ensureAwake(AGENT, "takeover");
    held.taken.delete(AGENT);
    await m.reevaluate(AGENT);
    expect(m.state(AGENT)).toBe("awake");
  });

  test("a proxy that proxy.conf can't hold (the schema refuses it) fails the start like any error: no container, no notice", async () => {
    proxy = { scheme: "http", host: "p.example.com", port: 3128, username: "alice" };
    const m = proxied();

    const err = await m.ensureAwake(AGENT, "takeover").catch((e: unknown) => e);

    expect((err as BrowserStartError).code).toBe("start_failed");
    expect((err as BrowserStartError).message).toBe("start_failed");
    expect(count("create")).toBe(0);
    expect(problems).toEqual([]);
  });
});

describe("cut", () => {
  test("cut, restore and isCut are in memory and don't touch Docker", () => {
    const m = manager();
    expect(m.isCut(AGENT)).toBe(false);
    m.cut(AGENT);
    expect(m.isCut(AGENT)).toBe(true);
    m.restore(AGENT);
    expect(m.isCut(AGENT)).toBe(false);
    expect(docker.calls).toEqual([]);
  });
});
