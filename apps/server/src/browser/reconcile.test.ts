import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { RunnerBrowser } from "../runners/types.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { type BrowserHolds, BrowserManager } from "./manager.ts";
import { closeBrowsersForShutdown, reconcileBrowsers } from "./reconcile.ts";
import { LABEL_BROWSER_OF } from "./spec.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser } from "./testing/fake-cdp.ts";
import { fakeForwarderExec } from "./testing/fake-forwarder.ts";
import { testForwarderCert } from "./testing/forwarder-cert.ts";
import {
  browserLabelsOf,
  folderStorage,
  profileOf,
  TEST_BROWSER_OWNER,
  thisMachineBrowser,
} from "./testing/storage.ts";

/** Spec §4.6: boot reconcile and the clean shutdown, over the real manager, a fake Docker and fake browsers. */
const IMAGE = "ghcr.io/usebrownie/brownie/browser:latest";

type Agent = {
  id: string;
  ref: string;
  state: "live" | "archived" | "terminated" | "unknown";
  browserOn: boolean;
  requestOpen: boolean;
  /** The runner its workspace is recorded on (`workload_runner_id`). */
  runnerId: string | null;
  cdp: FakeCdpBrowser;
};

let workdir: string;
let docker: FakeDockerClient;
/** The browser containers' tmpfs, as their exec filled them (a seeded running one: its token). */
let fwd: ReturnType<typeof fakeForwarderExec>;
let agents: Map<string, Agent>;
/** An agent's runner's browser, when it isn't this machine's. */
let runnerOf: Map<string, RunnerBrowser>;
let held: { awake: Set<string>; taken: Set<string>; request: Set<string> };
let log: FastifyBaseLogger;
let logged: { level: string; args: unknown[] }[];

const holds: BrowserHolds = {
  agentAwake: (id) => held.awake.has(id),
  takenOver: (id) => held.taken.has(id),
  requestOpen: (id) => held.request.has(id),
};

function manager() {
  return new BrowserManager({
    config: { browserImage: IMAGE, teamTimezone: "Europe/Paris" },
    uid: 1000,
    gid: 1000,
    holds,
    agentOf: async (id) => {
      const a = agents.get(id);
      return a && a.state !== "unknown"
        ? {
            ref: a.ref,
            runnerName: "gpu-box",
            storage: folderStorage(workdir, profileOf(a.ref)),
            browser: { enabled: a.browserOn },
            runner: runnerOf.get(id) ?? thisMachineBrowser(docker),
          }
        : undefined;
    },
    secrets: { valueOf: async () => undefined },
    log,
  });
}

/** This machine's runner, its browser on the test's Docker. */
const here = () => [{ name: "This machine", isolation: { browser: thisMachineBrowser(docker) } }];

const agentsPort = {
  stateOf: async (id: string) => agents.get(id)?.state ?? "unknown",
  browserOn: async (id: string) => agents.get(id)?.browserOn ?? false,
  requestOpen: async (id: string) => agents.get(id)?.requestOpen ?? false,
  runnerOf: async (id: string) => agents.get(id)?.runnerId ?? null,
};

/** An agent, and its browser container as a previous run left it (running or stopped), with the token it started with. */
async function seed(
  id: string,
  o: Partial<Omit<Agent, "id" | "ref" | "cdp">> & { running: boolean },
): Promise<Agent> {
  const ref = `ref-${id}`;
  const cdp = await createFakeCdpBrowser({ tls: testForwarderCert() });
  const a: Agent = {
    id,
    ref,
    state: o.state ?? "live",
    browserOn: o.browserOn ?? true,
    requestOpen: o.requestOpen ?? false,
    runnerId: o.runnerId === undefined ? TEST_BROWSER_OWNER.runnerId : o.runnerId,
    cdp,
  };
  agents.set(id, a);
  fwd.seed(`c-${id}`, `token-${id}`);
  cdp.token = `token-${id}`;
  docker.volumes.set(profileOf(ref), browserLabelsOf(id));
  const name = profileOf(ref);
  docker.containers.set(name, {
    id: `c-${id}`,
    name,
    running: o.running,
    labels: browserLabelsOf(id),
    opts: {
      name,
      HostConfig: {
        PortBindings: { "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }] },
      },
    },
    ports: o.running ? { "9410/tcp": cdp.port } : {},
  });
  // Chromium is the container's main process: Browser.close makes it exit.
  cdp.onBrowserClose(() => {
    const c = docker.containers.get(name);
    if (c?.running) docker.exit(c.id);
  });
  return a;
}

const containerOf = (a: Agent) => docker.containers.get(profileOf(a.ref));
const closed = (a: Agent) => a.cdp.calls.some((c) => c.method === "Browser.close");
const opsOn = (op: string, a: Agent) =>
  docker.calls.filter((c) => c.op === op && c.args[0] === `c-${a.id}`).length;

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-rec-work-")));
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
  agents = new Map();
  // Each start's exec gives the agent's fake browser its fresh token.
  fwd = fakeForwarderExec(docker, {
    cert: testForwarderCert(),
    onToken: (c, token) => {
      const a = agents.get(c.labels[LABEL_BROWSER_OF] ?? "");
      if (a) a.cdp.token = token;
    },
  });
  runnerOf = new Map();
  held = { awake: new Set(), taken: new Set(), request: new Set() };
  logged = [];
  const rec =
    (level: string) =>
    (...args: unknown[]) =>
      void logged.push({ level, args });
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
  for (const a of agents.values()) await a.cdp.close();
  await rm(workdir, { recursive: true, force: true });
});

describe("reconcileBrowsers (spec §4.6)", () => {
  test.each([
    ["terminated", { state: "terminated" as const }, false],
    ["archived", { state: "archived" as const }, true],
    ["with the setting off", { browserOn: false }, true],
  ])(
    "an agent %s: its running browser is closed gracefully and removed; its profile volume goes only when terminated",
    async (_n, o, profileKept) => {
      const a = await seed("a1", { running: true, ...o, requestOpen: true });

      await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

      expect(closed(a)).toBe(true);
      expect(opsOn("stop", a)).toBe(0); // it exited by itself on Browser.close
      expect(containerOf(a)).toBeUndefined();
      expect(docker.volumes.has(profileOf(a.ref))).toBe(profileKept);
    },
  );

  test("a terminated agent's profile volume is deleted and nothing else's", async () => {
    const gone = await seed("a1", { running: false, state: "terminated" });
    const kept = await seed("a2", { running: false });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect([...docker.volumes.keys()]).toEqual([profileOf(kept.ref)]);
    expect(docker.volumes.has(profileOf(gone.ref))).toBe(false);
  });

  test("a terminated agent's profile volume with no container left is deleted; an archived or unknown one's stays", async () => {
    const gone = await seed("gone", { running: false, state: "terminated" });
    const archived = await seed("archived", { running: false, state: "archived" });
    const other = await seed("other", { running: false, state: "unknown" });
    for (const a of [gone, archived, other]) docker.containers.delete(profileOf(a.ref));

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect([...docker.volumes.keys()].sort()).toEqual(
      [profileOf(archived.ref), profileOf(other.ref)].sort(),
    );
  });

  test.each([
    ["running", true],
    ["stopped", false],
  ])(
    "an agent unknown to this server: its %s browser is left alone (another server on the host may own it)",
    async (_n, running) => {
      const a = await seed("a1", { running, state: "unknown" });

      await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort, log });

      expect(closed(a)).toBe(false);
      expect(containerOf(a)?.running).toBe(running);
      expect(docker.calls.filter((c) => c.args[0] === `c-${a.id}`)).toEqual([]);
      expect(docker.volumes.has(profileOf(a.ref))).toBe(true);
    },
  );

  test("an ended agent's stopped browser is removed without a close", async () => {
    const a = await seed("a1", { running: false, state: "archived" });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)).toBeUndefined();
  });

  test("an agent with an open handoff request: its running browser is left running", async () => {
    const a = await seed("a1", { running: true, requestOpen: true });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)?.running).toBe(true);
    expect(opsOn("stop", a)).toBe(0);
    expect(opsOn("remove", a)).toBe(0);
  });

  test("otherwise the running browser is closed gracefully and stopped, never removed", async () => {
    const a = await seed("a1", { running: true });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(true);
    expect(containerOf(a)?.running).toBe(false);
    expect(opsOn("remove", a)).toBe(0);
  });

  test("a live agent's stopped browser is left alone", async () => {
    const a = await seed("a1", { running: false });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(containerOf(a)?.running).toBe(false);
    expect(opsOn("remove", a)).toBe(0);
    expect(opsOn("start", a)).toBe(0);
  });

  test("every session at once, and one agent's failure doesn't stop the others", async () => {
    const gone = await seed("gone", { running: true, state: "terminated" });
    const kept = await seed("kept", { running: true, requestOpen: true });
    const slept = await seed("slept", { running: true });
    const broken = await seed("broken", { running: true });
    const port = {
      ...agentsPort,
      stateOf: async (id: string) => {
        if (id === "broken") throw new Error("db down");
        return agentsPort.stateOf(id);
      },
    };

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: port, log });

    expect(containerOf(gone)).toBeUndefined();
    expect(containerOf(kept)?.running).toBe(true);
    expect(containerOf(slept)?.running).toBe(false);
    expect(containerOf(broken)?.running).toBe(true);
    expect(logged.some((l) => l.level === "error" || l.level === "warn")).toBe(true);
  });

  test("a container labelled browser-of with no agent id is never touched", async () => {
    const a = await seed("a1", { running: true, state: "unknown" });
    const c = containerOf(a);
    if (c) c.labels[LABEL_BROWSER_OF] = "";

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)?.running).toBe(true);
  });

  test("unreachable Docker is logged and boot goes on", async () => {
    docker.listByLabel = async () => {
      throw new Error("connect ENOENT /var/run/docker.sock");
    };
    await expect(
      reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort, log }),
    ).resolves.toEqual({ skipped: ["This machine"] });
    expect(logged.some((l) => l.level === "warn" || l.level === "info")).toBe(true);
  });

  test("reconcile skips an unreachable runner and removes nothing of it", async () => {
    const near = await seed("near", { running: false, state: "terminated" });
    // A terminated agent's stopped browser and profile on another runner, whose Docker can't be reached.
    const farAgent = await seed("far", { running: false, state: "terminated" });
    const far = new FakeDockerClient();
    const name = profileOf(farAgent.ref);
    const c = docker.containers.get(name);
    if (!c) throw new Error("not seeded");
    far.containers.set(name, c);
    far.volumes.set(name, browserLabelsOf(farAgent.id));
    docker.containers.delete(name);
    docker.volumes.delete(name);
    runnerOf.set(farAgent.id, thisMachineBrowser(far));
    far.down = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const runners = [...here(), { name: "Far", isolation: { browser: thisMachineBrowser(far) } }];

    const r = await reconcileBrowsers({ runners, manager: manager(), agents: agentsPort, log });

    expect(r).toEqual({ skipped: ["Far"] });
    // The reachable runner's are reconciled; nothing of the unreachable one is removed.
    expect(containerOf(near)).toBeUndefined();
    expect(docker.volumes.has(profileOf(near.ref))).toBe(false);
    expect(far.containers.has(name)).toBe(true);
    expect(far.volumes.has(name)).toBe(true);
    expect(far.ops().filter((op) => op === "remove" || op === "volumeRemove")).toEqual([]);
    expect(logged).toContainEqual({
      level: "warn",
      args: [
        { runner: "Far", code: "ECONNREFUSED" },
        expect.stringContaining("couldn't be listed"),
      ],
    });

    // Back: its reconcile removes them.
    far.down = undefined;
    expect(
      await reconcileBrowsers({
        runners: runners.slice(1),
        manager: manager(),
        agents: agentsPort,
        when: "ready",
      }),
    ).toEqual({ skipped: [] });
    expect(far.containers.has(name)).toBe(false);
    expect(far.volumes.has(name)).toBe(false);
  });

  test("a stale reconcile for the former runner leaves the current runner's same-named browser and profile alone", async () => {
    // The agent moved from This machine (Host) to a Docker runner on the same daemon: its browser and profile there
    // have the same names, labelled with the new runner. The agent is terminated meanwhile; the former runner's
    // reconcile (back ready) must not take them: the new runner's own reconcile does.
    const current = { ...TEST_BROWSER_OWNER, runnerId: "00000000-0000-4000-8000-0000000000d1" };
    const a = await seed("moved", { running: true, state: "terminated" });
    const c = containerOf(a);
    if (!c) throw new Error("not seeded");
    c.labels = browserLabelsOf(a.id, current);
    docker.volumes.set(profileOf(a.ref), browserLabelsOf(a.id, current));
    runnerOf.set(a.id, thisMachineBrowser(docker, current));
    const former = [{ name: "Host", isolation: { browser: thisMachineBrowser(docker) } }];

    await reconcileBrowsers({
      runners: former,
      manager: manager(),
      agents: agentsPort,
      when: "ready",
    });

    expect(containerOf(a)?.running).toBe(true);
    expect(closed(a)).toBe(false);
    expect(docker.volumes.get(profileOf(a.ref))).toEqual(browserLabelsOf(a.id, current));
    expect(docker.ops().filter((op) => ["stop", "remove", "volumeRemove"].includes(op))).toEqual(
      [],
    );

    // Its own runner's reconcile does.
    await reconcileBrowsers({
      runners: [{ name: "Docker", isolation: { browser: thisMachineBrowser(docker, current) } }],
      manager: manager(),
      agents: agentsPort,
      when: "ready",
    });
    expect(containerOf(a)).toBeUndefined();
    expect(docker.volumes.has(profileOf(a.ref))).toBe(false);
  });

  test("another server's browser is never touched", async () => {
    // A terminated agent's browser and profile, as another server on the same Docker labels them.
    const other = { ...TEST_BROWSER_OWNER, serverId: "00000000-0000-4000-8000-0000000000ff" };
    const a = await seed("theirs", { running: true, state: "terminated" });
    const c = containerOf(a);
    if (!c) throw new Error("not seeded");
    c.labels = browserLabelsOf(a.id, other);
    docker.volumes.set(profileOf(a.ref), browserLabelsOf(a.id, other));

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(containerOf(a)?.running).toBe(true);
    expect(closed(a)).toBe(false);
    expect(docker.volumes.has(profileOf(a.ref))).toBe(true);
    expect(docker.ops().filter((op) => ["stop", "remove", "volumeRemove"].includes(op))).toEqual(
      [],
    );
  });

  test("a runner back ready removes an ended agent's browser but leaves a live agent's running one", async () => {
    const live = await seed("live", { running: true });
    const gone = await seed("gone", { running: false, state: "archived" });

    await reconcileBrowsers({
      runners: here(),
      manager: manager(),
      agents: agentsPort,
      when: "ready",
    });

    expect(containerOf(live)?.running).toBe(true);
    expect(closed(live)).toBe(false);
    expect(containerOf(gone)).toBeUndefined();
  });

  test("boot keeps an open-request agent's running browser and the first viewer attaches", async () => {
    const a = await seed("a1", { running: true, requestOpen: true });
    held.request.add(a.id);
    const m = manager();

    await reconcileBrowsers({ runners: here(), manager: m, agents: agentsPort });
    expect(a.cdp.connections).toBe(0); // reattached lazily, not at boot

    const controller = await m.attachIfRunning(a.id);

    expect(controller).toBeDefined();
    expect(m.controller(a.id)).toBe(controller);
    expect(m.state(a.id)).toBe("awake");
    expect(a.cdp.connections).toBe(1);
    expect(docker.ops()).not.toContain("create");
    expect(opsOn("start", a)).toBe(0);
    expect(containerOf(a)?.running).toBe(true);
    // The kept browser's own token: it was never rewritten.
    expect(a.cdp.token).toBe("token-a1");
  });

  test("a watcher never starts a sleeping browser", async () => {
    const a = await seed("a1", { running: false });
    const m = manager();

    expect(await m.attachIfRunning(a.id)).toBeUndefined();

    expect(m.state(a.id)).toBe("sleeping");
    expect(opsOn("start", a)).toBe(0);
    expect(docker.ops()).not.toContain("create");
  });
});

describe("a browser left on a former runner (runners spec §11)", () => {
  /** The runner the agent moved to. */
  const CURRENT = { ...TEST_BROWSER_OWNER, runnerId: "00000000-0000-4000-8000-0000000000d1" };
  /** A browser container and profile volume of `agentId` on `d`, labelled with `owner`. */
  const leave = (
    d: FakeDockerClient,
    agentId: string,
    o: { name: string; owner?: typeof TEST_BROWSER_OWNER; running?: boolean },
  ) => {
    const labels = browserLabelsOf(agentId, o.owner ?? TEST_BROWSER_OWNER);
    d.containers.set(o.name, {
      id: `c-${o.name}`,
      name: o.name,
      running: o.running ?? true,
      labels,
      opts: { name: o.name },
    });
    d.volumes.set(o.name, labels);
  };
  /**
   * The agent moved: its runner of record is now CURRENT, on its own Docker, where its browser runs (kept for an open
   * handoff request, so boot leaves it running too).
   */
  const moved = async (state: Agent["state"] = "live") => {
    const a = await seed("moved", {
      running: false,
      state,
      runnerId: CURRENT.runnerId,
      requestOpen: true,
    });
    docker.containers.delete(profileOf(a.ref));
    docker.volumes.delete(profileOf(a.ref));
    const current = new FakeDockerClient();
    leave(current, a.id, { name: profileOf(a.ref), owner: CURRENT });
    runnerOf.set(a.id, thisMachineBrowser(current, CURRENT));
    return { a, current };
  };
  const runnersWith = (current: FakeDockerClient) => [
    { name: "Former", isolation: { browser: thisMachineBrowser(docker) } },
    { name: "Current", isolation: { browser: thisMachineBrowser(current, CURRENT) } },
  ];

  test.each(["boot", "ready"] as const)(
    "at %s, a live agent's browser and profile on its former runner are removed there, and its current runner's are kept",
    async (when) => {
      const { a, current } = await moved();
      leave(docker, a.id, { name: "tl-test-browser-left" });

      const r = await reconcileBrowsers({
        runners: runnersWith(current),
        manager: manager(),
        agents: agentsPort,
        when,
      });

      expect(r).toEqual({ skipped: [] });
      expect(docker.containers.has("tl-test-browser-left")).toBe(false);
      expect(docker.volumes.has("tl-test-browser-left")).toBe(false);
      // Removed, not closed: no Browser.close, no stop; the containers first, then the profile.
      const ops = docker.ops().filter((op) => ["stop", "remove", "volumeRemove"].includes(op));
      expect(ops).toEqual(["remove", "volumeRemove"]);
      // The current runner's browser is the agent's own: never touched by the sweep.
      expect(current.containers.get(profileOf(a.ref))?.running).toBe(true);
      expect(current.volumes.has(profileOf(a.ref))).toBe(true);
      expect(current.ops().filter((op) => ["stop", "remove", "volumeRemove"].includes(op))).toEqual(
        [],
      );
    },
  );

  test("an archived agent's profile left on its former runner, with no container, goes too", async () => {
    const { a, current } = await moved("archived");
    leave(docker, a.id, { name: "tl-test-browser-left" });
    docker.containers.delete("tl-test-browser-left");

    await reconcileBrowsers({
      runners: runnersWith(current),
      manager: manager(),
      agents: agentsPort,
    });

    expect(docker.volumes.has("tl-test-browser-left")).toBe(false);
  });

  test("only this agent's browsers of this server and that runner are removed: both labels must match", async () => {
    const { a, current } = await moved();
    leave(docker, a.id, { name: "tl-test-browser-left" });
    // On the former runner's Docker: the agent's browser of another server, and the one of the agent's current runner
    // (a runner sharing that Docker), each under its own name.
    const other = { ...TEST_BROWSER_OWNER, serverId: "00000000-0000-4000-8000-0000000000ff" };
    leave(docker, a.id, { name: "tl-test-browser-other-server", owner: other });
    leave(docker, a.id, { name: "tl-test-browser-current", owner: CURRENT });

    await reconcileBrowsers({
      runners: runnersWith(current).slice(0, 1),
      manager: manager(),
      agents: agentsPort,
    });

    expect(docker.containers.has("tl-test-browser-left")).toBe(false);
    expect(docker.volumes.has("tl-test-browser-left")).toBe(false);
    for (const name of ["tl-test-browser-other-server", "tl-test-browser-current"]) {
      expect(docker.containers.get(name)?.running).toBe(true);
      expect(docker.volumes.has(name)).toBe(true);
    }
  });

  test.each([
    ["recorded on that runner", TEST_BROWSER_OWNER.runnerId],
    ["with no runner recorded", null],
  ])("an agent %s keeps its browser there", async (_n, runnerId) => {
    const a = await seed("a1", { running: true, runnerId, requestOpen: true });

    await reconcileBrowsers({ runners: here(), manager: manager(), agents: agentsPort });

    expect(containerOf(a)?.running).toBe(true);
    expect(docker.volumes.has(profileOf(a.ref))).toBe(true);
    expect(docker.ops().filter((op) => ["stop", "remove", "volumeRemove"].includes(op))).toEqual(
      [],
    );
  });

  test("a former runner that can't be listed: nothing of it is removed, nothing throws, and it is swept when back", async () => {
    const { a, current } = await moved();
    leave(docker, a.id, { name: "tl-test-browser-left" });
    docker.down = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

    const r = await reconcileBrowsers({
      runners: runnersWith(current),
      manager: manager(),
      agents: agentsPort,
      log,
    });

    expect(r).toEqual({ skipped: ["Former"] });
    expect(docker.containers.has("tl-test-browser-left")).toBe(true);
    expect(docker.volumes.has("tl-test-browser-left")).toBe(true);
    expect(current.containers.get(profileOf(a.ref))?.running).toBe(true);

    docker.down = undefined;
    await reconcileBrowsers({
      runners: runnersWith(current).slice(0, 1),
      manager: manager(),
      agents: agentsPort,
      when: "ready",
    });
    expect(docker.containers.has("tl-test-browser-left")).toBe(false);
    expect(docker.volumes.has("tl-test-browser-left")).toBe(false);
  });
});

describe("closeBrowsersForShutdown (spec §4.6)", () => {
  test("a clean shutdown closes awake browsers except one with an open request", async () => {
    const a = await seed("a1", { running: false });
    const b = await seed("b1", { running: false });
    const m = manager();
    // Like the manager's tests: each start's host port is the agent's fake browser, given the fresh token.
    docker.portFor = (c) => (c.labels[LABEL_BROWSER_OF] === a.id ? a : b).cdp.port;
    const start = (x: Agent) => m.ensureAwake(x.id, "takeover");
    await start(a);
    await start(b);
    expect(containerOf(a)?.running).toBe(true);
    expect(containerOf(b)?.running).toBe(true);

    await closeBrowsersForShutdown(m, (id) => id === b.id);

    expect(closed(a)).toBe(true);
    expect(containerOf(a)?.running).toBe(false);
    expect(m.state(a.id)).toBe("sleeping");
    expect(closed(b)).toBe(false);
    expect(containerOf(b)?.running).toBe(true);
  });

  test("a close that fails is logged with the agent and its code, and never stops the others", async () => {
    const m = manager();
    vi.spyOn(m, "active").mockReturnValue(["a1", "b1"]);
    const slept: string[] = [];
    vi.spyOn(m, "sleep").mockImplementation(async (id) => {
      if (id === "a1") throw Object.assign(new Error("docker down"), { code: "ECONNREFUSED" });
      slept.push(id);
      return true;
    });

    await closeBrowsersForShutdown(m, () => false, log);

    expect(slept).toEqual(["b1"]);
    expect(logged).toContainEqual({
      level: "warn",
      args: [{ agent: "a1", code: "ECONNREFUSED" }, expect.stringContaining("browser")],
    });
  });
});
