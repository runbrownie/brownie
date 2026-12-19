import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { type BrowserHolds, BrowserManager } from "./manager.ts";
import { closeBrowsersForShutdown, reconcileBrowsers } from "./reconcile.ts";
import { browserRunDir } from "./run-dir.ts";
import { browserContainerName, LABEL_BROWSER_OF } from "./spec.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser } from "./testing/fake-cdp.ts";
import { folderStorage, profileOf } from "./testing/storage.ts";

/** Spec §4.6: boot reconcile and the clean shutdown, over the real manager, a fake Docker and fake browsers. */
const IMAGE = "ghcr.io/usebrownie/brownie/browser:latest";

type Agent = {
  id: string;
  ref: string;
  state: "live" | "archived" | "terminated" | "unknown";
  browserOn: boolean;
  requestOpen: boolean;
  cdp: FakeCdpBrowser;
};

let runRoot: string;
let workdir: string;
let docker: FakeDockerClient;
let agents: Map<string, Agent>;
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
    docker,
    runRoot,
    config: { browserImage: IMAGE, teamTimezone: "Europe/Paris" },
    uid: 1000,
    gid: 1000,
    holds,
    agentOf: async (id) => {
      const a = agents.get(id);
      return a && a.state !== "unknown"
        ? {
            ref: a.ref,
            storage: folderStorage(workdir, profileOf(a.ref)),
            browser: { enabled: a.browserOn },
          }
        : undefined;
    },
    secrets: { valueOf: async () => undefined },
    log,
    env: {},
  });
}

const agentsPort = {
  stateOf: async (id: string) => agents.get(id)?.state ?? "unknown",
  browserOn: async (id: string) => agents.get(id)?.browserOn ?? false,
  requestOpen: async (id: string) => agents.get(id)?.requestOpen ?? false,
};

/** An agent, and its browser container as a previous run left it (running or stopped), with the token it started with. */
async function seed(
  id: string,
  o: Partial<Omit<Agent, "id" | "ref" | "cdp">> & { running: boolean },
): Promise<Agent> {
  const ref = `ref-${id}`;
  const cdp = await createFakeCdpBrowser();
  const a: Agent = {
    id,
    ref,
    state: o.state ?? "live",
    browserOn: o.browserOn ?? true,
    requestOpen: o.requestOpen ?? false,
    cdp,
  };
  agents.set(id, a);
  const run = browserRunDir(runRoot, ref);
  mkdirSync(run, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(run, "token"), `token-${id}`, { mode: 0o600 });
  cdp.token = `token-${id}`;
  docker.volumes.set(profileOf(ref), { [LABEL_BROWSER_OF]: id });
  const name = browserContainerName(ref);
  docker.containers.set(name, {
    id: `c-${id}`,
    name,
    running: o.running,
    labels: { [LABEL_BROWSER_OF]: id },
    opts: {
      name,
      HostConfig: {
        PortBindings: { "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }] },
        Mounts: [{ Type: "bind", Source: run, Target: "/run/browser", ReadOnly: true }],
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

const containerOf = (a: Agent) => docker.containers.get(browserContainerName(a.ref));
const closed = (a: Agent) => a.cdp.calls.some((c) => c.method === "Browser.close");
const opsOn = (op: string, a: Agent) =>
  docker.calls.filter((c) => c.op === op && c.args[0] === `c-${a.id}`).length;

beforeEach(async () => {
  runRoot = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-rec-run-")));
  workdir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "browser-rec-work-")));
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:browser1", labels: {} });
  agents = new Map();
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
  await rm(runRoot, { recursive: true, force: true });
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

      await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

      expect(closed(a)).toBe(true);
      expect(opsOn("stop", a)).toBe(0); // it exited by itself on Browser.close
      expect(containerOf(a)).toBeUndefined();
      expect(docker.volumes.has(profileOf(a.ref))).toBe(profileKept);
    },
  );

  test("a terminated agent's profile volume is deleted and nothing else's", async () => {
    const gone = await seed("a1", { running: false, state: "terminated" });
    const kept = await seed("a2", { running: false });

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

    expect([...docker.volumes.keys()]).toEqual([profileOf(kept.ref)]);
    expect(docker.volumes.has(profileOf(gone.ref))).toBe(false);
  });

  test("a terminated agent's profile volume with no container left is deleted; an archived or unknown one's stays", async () => {
    const gone = await seed("gone", { running: false, state: "terminated" });
    const archived = await seed("archived", { running: false, state: "archived" });
    const other = await seed("other", { running: false, state: "unknown" });
    for (const a of [gone, archived, other]) docker.containers.delete(browserContainerName(a.ref));

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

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

      await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort, log });

      expect(closed(a)).toBe(false);
      expect(containerOf(a)?.running).toBe(running);
      expect(docker.calls.filter((c) => c.args[0] === `c-${a.id}`)).toEqual([]);
      expect(docker.volumes.has(profileOf(a.ref))).toBe(true);
    },
  );

  test("an ended agent's stopped browser is removed without a close", async () => {
    const a = await seed("a1", { running: false, state: "archived" });

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)).toBeUndefined();
  });

  test("an agent with an open handoff request: its running browser is left running", async () => {
    const a = await seed("a1", { running: true, requestOpen: true });

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)?.running).toBe(true);
    expect(opsOn("stop", a)).toBe(0);
    expect(opsOn("remove", a)).toBe(0);
  });

  test("otherwise the running browser is closed gracefully and stopped, never removed", async () => {
    const a = await seed("a1", { running: true });

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(true);
    expect(containerOf(a)?.running).toBe(false);
    expect(opsOn("remove", a)).toBe(0);
  });

  test("a live agent's stopped browser is left alone", async () => {
    const a = await seed("a1", { running: false });

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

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

    await reconcileBrowsers({ docker, manager: manager(), agents: port, log });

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

    await reconcileBrowsers({ docker, manager: manager(), agents: agentsPort });

    expect(closed(a)).toBe(false);
    expect(containerOf(a)?.running).toBe(true);
  });

  test("unreachable Docker is logged and boot goes on", async () => {
    docker.listByLabel = async () => {
      throw new Error("connect ENOENT /var/run/docker.sock");
    };
    await expect(
      reconcileBrowsers({ docker, manager: manager(), agents: agentsPort, log }),
    ).resolves.toBeUndefined();
    expect(logged.some((l) => l.level === "warn" || l.level === "info")).toBe(true);
  });

  test("boot keeps an open-request agent's running browser and the first viewer attaches", async () => {
    const a = await seed("a1", { running: true, requestOpen: true });
    held.request.add(a.id);
    const m = manager();

    await reconcileBrowsers({ docker, manager: m, agents: agentsPort });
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

describe("closeBrowsersForShutdown (spec §4.6)", () => {
  test("a clean shutdown closes awake browsers except one with an open request", async () => {
    const a = await seed("a1", { running: false });
    const b = await seed("b1", { running: false });
    const m = manager();
    // Like the manager's tests: each start's host port is the agent's fake browser, which accepts the fresh token.
    docker.portFor = (c) => {
      const x = c.labels[LABEL_BROWSER_OF] === a.id ? a : b;
      x.cdp.token = readFileSync(path.join(browserRunDir(runRoot, x.ref), "token"), "utf8");
      return x.cdp.port;
    };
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
