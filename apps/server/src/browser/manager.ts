import { mkdir } from "node:fs/promises";
import type { Duplex } from "node:stream";
import { type BrowserConfig, runnerLabel } from "@brownie/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.ts";
import {
  AGENT_GID,
  AGENT_UID,
  LABEL_SERVER,
  LABEL_SPEC_HASH,
  LABEL_WORKLOAD_OF,
} from "../runners/isolation/docker/container-spec.ts";
import type { ForwarderAddress, RunnerBrowser, WorkloadRef } from "../runners/types.ts";
import type { ContainerInfo, DockerClient } from "../runtime/docker/client.ts";
import type { SessionClock } from "../viewports/sessions.ts";
import { withTimeout } from "../with-timeout.ts";
import { fetchJsonVersion } from "./cdp-client.ts";
import { BrowserController } from "./controller.ts";
import {
  type ForwarderPin,
  newForwarderToken,
  provisionForwarder,
  readForwarder,
} from "./forwarder-secrets.ts";
import { pinnedTls } from "./forwarder-tls.ts";
import { proxyPasswordProblem, renderProxyConf } from "./proxy-conf.ts";
import {
  type BrowserStorage,
  browserCreateOptions,
  browserOwnerLabels,
  downloadsDirOf,
  isBrowserOf,
  LABEL_BROWSER_OF,
} from "./spec.ts";
import type { Unsupported } from "./support.ts";

export type BrowserState =
  | "off"
  | "unsupported"
  | "sleeping"
  | "starting"
  | "awake"
  | "unreachable";
/**
 * The forwarder of an awake browser (runners spec §11): its address as the runner sees it, reached through `connect`,
 * which speaks TLS accepting only the certificate the browser made at its start.
 */
export type BrowserEndpoint = ForwarderAddress & {
  token: string;
  wsPath: string /* /devtools/browser/<id> */;
};
export type SleepReason =
  | "hibernated"
  | "takeover_ended"
  | "request_resolved"
  | "shutdown"
  | "boot"
  /** A proxy change at the config restart (spec §9): the agent's restarting process doesn't hold it up. */
  | "config";
export type RemoveReason = "ended" | "setting_off" | "boot";
export interface BrowserHolds {
  agentAwake(agentId: string): boolean;
  takenOver(agentId: string): boolean;
  requestOpen(agentId: string): boolean;
}
/** `runner` is the runner's label, with an unsupported reason (CPO cl.55). */
export type BrowserChange = {
  state: BrowserState;
  pulling?: true;
  reason?: Unsupported;
  runner?: string;
};
/** What the agent runtime calls (Task 2.6): reevaluate and remove fire and forget; cut and restore in memory. */
export type BrowserPort = Pick<
  BrowserManager,
  "reevaluate" | "remove" | "sleep" | "cut" | "restore"
> &
  /** The Browser setting is on (again): an `off` left by its last remove reads sleeping. */
  Partial<Pick<BrowserManager, "settingOn">> &
  /** A terminated agent's profile volume goes with it. */
  Partial<Pick<BrowserManager, "deleteProfile">> &
  /** The status frame's `live.browser` (spec §4.1). */
  Partial<Pick<BrowserManager, "state">>;
/** Why a start failed on the agent's proxy (spec §10): the agent gets a `browser_start_failed` notice naming it. */
export type BrowserStartProblem = "proxy_password_refused" | "proxy_secret_missing";

export type AttachController = (
  e: BrowserEndpoint,
  o: { downloadsDir: string; log: FastifyBaseLogger; agent?: string; closeOnly?: boolean },
) => Promise<BrowserController>;

export type BrowserStartErrorCode =
  | "unsupported"
  | "start_timeout"
  | "start_failed"
  | "foreign_container";
/** A browser failure as a code for the log: a `BrowserStartError`'s (or a Docker error's) code, else "failed". */
export const browserErrorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? String(code) : "failed";
};

export class BrowserStartError extends Error {
  constructor(
    readonly code: BrowserStartErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "BrowserStartError";
  }
}

/** Spec §4.2: the relay's agent waits at most this for a start. */
const START_BOUND_MS = 4000;
const POLL_MS = 50;
/** A started container whose forwarder never answers is a failed start, not a start in flight forever. */
const READY_BOUND_MS = 30_000;
/**
 * The whole attach, whatever the controller does: past it the start fails instead of pending forever. The controller
 * bounds its own steps too (the WebSocket handshake, 5 s, and its setup commands, 5 s).
 */
const ATTACH_BOUND_MS = 10_000;
/** Spec §4.3: the graceful close waits this long for the container to exit by itself. */
const CLOSE_WAIT_MS = 5000;
/** Spec §4.1: after a controller drop, how long the container gets to show it exited (sleeping) or not (unreachable). */
const DROP_WAIT_MS = 2000;
/** `docker stop`'s grace before SIGKILL. */
const STOP_SECONDS = 10;
/** The bound on one Docker call (a stop adds its grace period): a daemon that never answers fails the call instead of
 *  hanging the agent's chain and shutdown with it. The image pull is bounded by its abort signal instead. */
const DOCKER_CALL_MS = 30_000;
const LANG = "en-US.UTF-8";

const systemClock: SessionClock = {
  now: () => Date.now(),
  set: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return () => clearTimeout(h);
  },
};

type Entry = {
  state: BrowserState;
  pulling?: true;
  reason?: Unsupported;
  /** The runner's label, with `reason`. */
  label?: string;
  /** The start every concurrent caller shares (Review Focus 2). */
  start?: Promise<BrowserEndpoint>;
  /** Aborts the start in flight (its pull included): remove and shutdown never queue behind a stuck step. */
  abort?: AbortController;
  endpoint?: BrowserEndpoint;
  containerId?: string;
  controller?: BrowserController;
  cut: boolean;
  /** The agent's runner's browser, as last read: a close or remove still reaches it when the agent can't be read. */
  runner?: RunnerBrowser;
  /** The workload the browser runs beside (its network's), as last read: its stop frees that network. */
  owner?: WorkloadRef;
  /** Starts, sleeps and removes run one at a time per agent, in call order. */
  chain: Promise<unknown>;
  /** Bumped by every start and attach, and by every sleep and remove as it begins and ends: a drop's late check never overwrites what they decided. */
  epoch: number;
  /**
   * A proxy change's sleep (`sleep("config")`) refused by a person's hold: the browser still runs on the old proxy, so
   * the sleep runs when the holds clear (`reevaluate`). Cleared by any sleep that closes it, a remove, or a start that
   * writes proxy.conf afresh.
   */
  configSleepOwed?: true;
};

/** An agent as the browser needs it: its ref, its storage, its Browser setting and its runner's browser. */
export type BrowserAgent = {
  ref: string;
  storage: BrowserStorage & { serverId: string; ownerId: string; ownerRef: string };
  browser: BrowserConfig;
  /** Its runner's browser (spec §11): undefined on a runner whose Isolation has none (`capabilities.browser`). */
  runner: RunnerBrowser | undefined;
  /** Its runner's name; `runnerLabel(name)` is what an unsupported state tells the viewer. */
  runnerName: string;
};

export type BrowserManagerDeps = {
  config: Pick<Config, "browserImage" | "teamTimezone">;
  uid: number;
  gid: number;
  holds: BrowserHolds;
  /** The agent, with its runner of record's browser; undefined for an agent this server doesn't know. */
  agentOf(agentId: string): Promise<BrowserAgent | undefined>;
  /** A secret's value by key (the proxy password, spec §10); undefined when there is none. Never logged. */
  secrets: { valueOf(name: string): Promise<string | undefined> };
  /** A start failed on the agent's proxy: the runtime queues the passive notice (spec §10). */
  onStartProblem?(agentId: string, problem: BrowserStartProblem): void;
  log: FastifyBaseLogger;
  clock?: SessionClock;
  startBoundMs?: number;
  /** Attaches the controller; defaults to `BrowserController.attach`. */
  attach?: AttachController;
};

/**
 * Every rule about the agents' browser containers (spec §4): a lazy start shared by concurrent callers, the graceful
 * close (Browser.close, then `docker stop` after 5 s), removal and the cut. Docker labels are the truth. Each agent's
 * container and volumes are on its runner's own Docker, and its forwarder is reached through that runner's Connection
 * (runners spec §11): every call goes through the agent's runner's `browser`.
 */
export class BrowserManager {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(agentId: string, s: BrowserChange) => void>();
  private readonly cutListeners = new Set<(agentId: string) => void>();
  private readonly clock: SessionClock;
  private readonly startBoundMs: number;
  private readonly attach: AttachController;

  constructor(private readonly d: BrowserManagerDeps) {
    this.clock = d.clock ?? systemClock;
    this.startBoundMs = d.startBoundMs ?? START_BOUND_MS;
    this.attach = d.attach ?? BrowserController.attach;
  }

  /**
   * Makes the agent's browser awake with its controller attached. Concurrent calls share one start. An "agent" call
   * gives up after `startBoundMs` with `start_timeout` while the start goes on; a "takeover" waits, image pull included.
   */
  ensureAwake(agentId: string, why: "agent" | "takeover"): Promise<BrowserEndpoint> {
    const e = this.entry(agentId);
    if (e.state === "awake" && e.endpoint && e.controller && !e.start)
      return Promise.resolve(e.endpoint);
    if (!e.start) {
      e.epoch++;
      this.set(agentId, e, "starting");
      const ac = new AbortController();
      const p = this.serial(e, () => this.runStart(agentId, e, ac.signal));
      e.start = p;
      e.abort = ac;
      const clear = () => {
        if (e.start === p) e.start = undefined;
        if (e.abort === ac) e.abort = undefined;
      };
      p.then(clear, clear);
    }
    const start = e.start as Promise<BrowserEndpoint>;
    return why === "takeover" ? start : this.bounded(start);
  }

  /**
   * A watcher's lazy reattach (spec §4.6, Review Focus 3): a browser left running across a restart (an open handoff
   * request) gets its controller and reads awake. Never starts a stopped or missing container (P11): undefined then.
   * Shares a start already in flight.
   */
  attachIfRunning(agentId: string): Promise<BrowserController | undefined> {
    const e = this.entry(agentId);
    if (e.state === "awake" && e.controller && !e.start) return Promise.resolve(e.controller);
    if (e.start)
      return e.start.then(
        () => e.controller,
        () => undefined,
      );
    const ac = new AbortController();
    e.abort = ac;
    e.epoch++;
    const p = this.serial(e, async () => {
      if (e.state === "awake" && e.controller) return e.controller;
      const runner = await this.runnerOf(agentId, e);
      if (!runner || !(await this.containersOf(runner, agentId)).some((c) => c.running))
        return undefined;
      try {
        await this.runStart(agentId, e, ac.signal, { attachOnly: true });
        return e.controller;
      } catch {
        return undefined;
      }
    });
    const clear = () => {
      if (e.abort === ac) e.abort = undefined;
    };
    p.then(clear, clear);
    return p;
  }

  /** Agents whose browser may be up (starting, awake or unreachable): what a clean shutdown closes (spec §4.6). */
  active(): string[] {
    return [...this.entries]
      .filter(
        ([, e]) =>
          e.start || e.state === "starting" || e.state === "awake" || e.state === "unreachable",
      )
      .map(([id]) => id);
  }

  /**
   * Sleeps the browser when nothing holds it up any more (spec §4.2). An agent this manager hasn't seen (after a
   * restart, a running browser kept for an open request) goes through `sleep`, which asks Docker.
   */
  async reevaluate(agentId: string): Promise<void> {
    const e = this.entry(agentId);
    // A proxy change a takeover or an open request held off: the agent's own hold doesn't keep the old proxy.
    if (e.configSleepOwed && !this.heldByPeople(agentId)) {
      await this.sleep(agentId, "config");
      return;
    }
    if (this.held(agentId)) return;
    if (!e.start && (e.state === "off" || e.state === "unsupported")) return;
    await this.sleep(agentId, "hibernated");
  }

  /**
   * The graceful close (spec §4.3); a no-op when sleeping. Refused (false) while a hold remains, and runs after a start
   * in flight, never in its middle. By contract, "shutdown" and "boot" ignore the holds (an open handoff request
   * included: Task 2.6's caller decides about those) and abort a start in flight instead of waiting for it.
   */
  sleep(agentId: string, why: SleepReason): Promise<boolean> {
    const e = this.entry(agentId);
    if (why === "shutdown" || why === "boot") e.abort?.abort();
    return this.serial(e, async () => {
      if (why === "config" && this.heldByPeople(agentId)) {
        e.configSleepOwed = true;
        return false;
      }
      if (why !== "config" && why !== "shutdown" && why !== "boot" && this.held(agentId))
        return false;
      e.configSleepOwed = undefined;
      e.epoch++;
      // Closing from here on: an ensureAwake now waits for a fresh start instead of getting the dying endpoint.
      e.endpoint = undefined;
      const runner = await this.runnerOf(agentId, e);
      if (runner) {
        try {
          for (const c of await this.containersOf(runner, agentId))
            if (c.running) await this.gracefulClose(runner, agentId, e, c.id);
        } finally {
          await this.stopped(runner, agentId, e);
        }
      }
      this.dropController(e);
      // Again at the end: a drop that landed during the close never decides over it.
      e.epoch++;
      if (e.state !== "off" && e.state !== "unsupported") this.set(agentId, e, "sleeping");
      return true;
    });
  }

  /**
   * A terminated or moved agent's profile volume is deleted (after `remove`, which took the container away) on its
   * runner's Docker, or on `o.runner` (a move's former runner): every volume there labelled as this agent's browser
   * profile, of this server and that runner. Best effort: a failure (an unreachable runner included) is logged and the
   * volume stays for the runner's next reconcile; the Isolation's `remove` deletes it with the home too.
   */
  deleteProfile(agentId: string, o: { runner?: RunnerBrowser } = {}): Promise<void> {
    const e = this.entry(agentId);
    return this.serial(e, async () => {
      try {
        const runner = o.runner ?? (await this.runnerOf(agentId, e));
        if (!runner) throw new Error("the agent's runner has no browser");
        const docker = runner.docker();
        const owner = await runner.identity();
        const left = (
          await this.docker("volume", docker.listVolumesByLabel(`${LABEL_BROWSER_OF}=${agentId}`))
        ).filter((v) => v.labels[LABEL_BROWSER_OF] === agentId && isBrowserOf(v.labels, owner));
        for (const v of left) await this.docker("volume", docker.volumeRemove(v.name));
      } catch (err) {
        this.d.log.warn(
          { agent: agentId, code: browserErrorCode(err) },
          "browser profile volume not removed",
        );
      }
    });
  }

  /**
   * Terminate, archive, a move or the setting turned off: graceful close, then remove the container (its tmpfs goes
   * with it, token and proxy.conf), on the agent's runner, or on `o.runner` (a move's former runner, a reconcile's
   * listed one). The profile stays (only `deleteProfile` removes it). A start in flight is aborted, not waited for.
   */
  remove(agentId: string, why: RemoveReason, o: { runner?: RunnerBrowser } = {}): Promise<void> {
    const e = this.entry(agentId);
    e.epoch++;
    e.abort?.abort();
    return this.serial(e, async () => {
      e.configSleepOwed = undefined;
      e.endpoint = undefined;
      const runner = o.runner ?? (await this.runnerOf(agentId, e));
      if (runner) {
        const docker = runner.docker();
        try {
          for (const c of await this.containersOf(runner, agentId)) {
            try {
              if (c.running) await this.gracefulClose(runner, agentId, e, c.id);
            } finally {
              await this.docker("remove", docker.remove(c.id, { force: true }));
            }
          }
        } finally {
          await this.stopped(runner, agentId, e);
        }
      }
      this.dropController(e);
      e.containerId = undefined;
      // Again at the end: a drop that landed during the close never decides over it.
      e.epoch++;
      this.set(agentId, e, why === "setting_off" ? "off" : "sleeping");
    });
  }

  /**
   * The Browser setting is on: an `off` (a remove for the setting off, or a start that found it off) becomes sleeping,
   * so a setting turned off and on again never reads off. After any remove or start in flight, in call order.
   */
  settingOn(agentId: string): Promise<void> {
    const e = this.entry(agentId);
    return this.serial(e, async () => {
      if (e.state === "off") this.set(agentId, e, "sleeping");
    });
  }

  /** Spec §6.5: new relay upgrades answer 423 until `restore`, and the relay closes the agent's open sockets. */
  cut(agentId: string): void {
    this.entry(agentId).cut = true;
    this.closeSockets(agentId);
  }

  /** Tells the cut listeners: the relay closes the agent's open sockets. */
  private closeSockets(agentId: string): void {
    for (const l of this.cutListeners) {
      try {
        l(agentId);
      } catch (err) {
        this.d.log.error({ agent: agentId, err }, "browser cut listener failed");
      }
    }
  }
  restore(agentId: string): void {
    const e = this.entries.get(agentId);
    if (e) e.cut = false;
  }
  isCut(agentId: string): boolean {
    return this.entries.get(agentId)?.cut ?? false;
  }

  state(agentId: string): BrowserState {
    return this.entries.get(agentId)?.state ?? "sleeping";
  }

  onChange(listener: (agentId: string, s: BrowserChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Told every cut and every controller drop (the relay closes the agent's sockets). */
  onCut(listener: (agentId: string) => void): () => void {
    this.cutListeners.add(listener);
    return () => this.cutListeners.delete(listener);
  }

  controller(agentId: string): BrowserController | undefined {
    return this.entries.get(agentId)?.controller;
  }

  // ---- internals ----

  private entry(agentId: string): Entry {
    let e = this.entries.get(agentId);
    if (!e) {
      e = { state: "sleeping", cut: false, chain: Promise.resolve(), epoch: 0 };
      this.entries.set(agentId, e);
    }
    return e;
  }

  private held(agentId: string): boolean {
    return this.d.holds.agentAwake(agentId) || this.heldByPeople(agentId);
  }

  /** A takeover or an open handoff request: a person may be using the browser. */
  private heldByPeople(agentId: string): boolean {
    const h = this.d.holds;
    return h.takenOver(agentId) || h.requestOpen(agentId);
  }

  private serial<T>(e: Entry, fn: () => Promise<T>): Promise<T> {
    const p = e.chain.then(fn, fn);
    e.chain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  private set(
    agentId: string,
    e: Entry,
    state: BrowserState,
    extra: Omit<BrowserChange, "state"> = {},
  ) {
    const same =
      e.state === state &&
      e.pulling === extra.pulling &&
      e.reason === extra.reason &&
      e.label === extra.runner;
    e.state = state;
    e.pulling = extra.pulling;
    e.reason = extra.reason;
    e.label = extra.runner;
    if (same) return;
    const change: BrowserChange = { state, ...extra };
    for (const l of this.listeners) {
      try {
        l(agentId, change);
      } catch (err) {
        this.d.log.error({ agent: agentId, err }, "browser state listener failed");
      }
    }
  }

  private bounded(start: Promise<BrowserEndpoint>): Promise<BrowserEndpoint> {
    return new Promise((resolve, reject) => {
      const cancel = this.clock.set(
        () => reject(new BrowserStartError("start_timeout")),
        this.startBoundMs,
      );
      start.then(
        (ep) => {
          cancel();
          resolve(ep);
        },
        (err: unknown) => {
          cancel();
          reject(err);
        },
      );
    });
  }

  /** One Docker call, bounded by `ms`. */
  private docker<T>(what: string, p: Promise<T>, ms = DOCKER_CALL_MS): Promise<T> {
    return withTimeout(p, ms, `Docker didn't answer the browser's ${what} within ${ms / 1000} s.`);
  }

  /**
   * The agent's runner's browser: read from the agent, else the one its last call used (an agent that can't be read
   * any more still has its container closed and removed); undefined when neither is known.
   */
  private async runnerOf(agentId: string, e: Entry): Promise<RunnerBrowser | undefined> {
    let runner: RunnerBrowser | undefined;
    try {
      const agent = await this.d.agentOf(agentId);
      runner = agent?.runner;
      if (agent) e.owner = { ownerId: agent.storage.ownerId, ownerRef: agent.storage.ownerRef };
    } catch (err) {
      this.d.log.warn(
        { agent: agentId, code: browserErrorCode(err) },
        "reading the browser's agent failed",
      );
    }
    if (runner) e.runner = runner;
    return runner ?? e.runner;
  }

  /**
   * The agent's browser no longer runs (a sleep, a remove, an exit): its runner frees the network it held when nothing
   * else runs on it (runners spec §11). Never fails the caller.
   */
  private async stopped(runner: RunnerBrowser, agentId: string, e: Entry): Promise<void> {
    if (!e.owner) return;
    await runner
      .stopped(e.owner)
      .catch((err: unknown) =>
        this.d.log.warn(
          { agent: agentId, code: browserErrorCode(err) },
          "freeing the browser's network failed",
        ),
      );
  }

  /**
   * Only containers labelled as this agent's browser, of this server and this runner, on the runner's Docker: a
   * foreign one (another server's, a former runner's of the same name) is never closed or removed.
   */
  private async containersOf(runner: RunnerBrowser, agentId: string): Promise<ContainerInfo[]> {
    const owner = await runner.identity();
    return (await this.docker("list", runner.docker().listByLabel(LABEL_BROWSER_OF))).filter(
      (c) => c.labels[LABEL_BROWSER_OF] === agentId && isBrowserOf(c.labels, owner),
    );
  }

  private async runStart(
    agentId: string,
    e: Entry,
    signal: AbortSignal,
    o: { attachOnly?: boolean } = {},
  ): Promise<BrowserEndpoint> {
    // A start queued behind another one finds it awake.
    if (e.state === "awake" && e.endpoint && e.controller) return e.endpoint;
    this.set(agentId, e, "starting");
    try {
      if (signal.aborted) throw aborted();
      // The chain moves on at the abort even if a step never returns; the start itself stops at its next step.
      return await Promise.race([this.start(agentId, e, signal, o), untilAborted(signal)]);
    } catch (err) {
      if (err instanceof NotRunning) {
        // A watcher's attach found the container stopped meanwhile: still sleeping, nothing failed.
        if (e.state === "starting") this.set(agentId, e, "sleeping");
        throw err;
      }
      const code = err instanceof BrowserStartError ? err.code : "start_failed";
      if (e.state === "starting") this.set(agentId, e, "unreachable");
      // The reason is logged, never shown raw; never the token.
      this.d.log.warn(
        { agent: agentId, code, err: err instanceof Error ? err.message : String(err) },
        "browser start failed",
      );
      throw err instanceof BrowserStartError ? err : new BrowserStartError("start_failed");
    }
  }

  private async start(
    agentId: string,
    e: Entry,
    signal: AbortSignal,
    o: { attachOnly?: boolean } = {},
  ): Promise<BrowserEndpoint> {
    const { config } = this.d;
    const step = () => {
      if (signal.aborted) throw aborted();
    };
    const agent = await this.d.agentOf(agentId);
    step();
    if (!agent) throw new BrowserStartError("start_failed", "unknown agent");
    if (!agent.browser.enabled) {
      this.set(agentId, e, "off");
      throw new BrowserStartError("start_failed", "the Browser setting is off");
    }
    const { runner } = agent;
    // The agent's runner has no browser (`capabilities.browser`): `no_browser`, naming the runner (CPO cl.55).
    const label = runnerLabel(agent.runnerName);
    if (!runner) {
      this.set(agentId, e, "unsupported", { reason: "no_browser", runner: label });
      throw new BrowserStartError("unsupported", "the agent's runner has no browser");
    }
    e.runner = runner;
    // The browser's container and volumes are on the agent's runner's own Docker (runners spec §11).
    const docker = runner.docker();

    // Runners spec §11: the agent's runner says where its browser can run.
    const support = await runner.support();
    step();
    if (!support.ok) {
      this.set(agentId, e, "unsupported", { reason: support.reason, runner: label });
      throw new BrowserStartError("unsupported", support.reason);
    }

    let imageId = await this.docker("inspect", docker.imageId(config.browserImage));
    if (imageId === undefined) {
      this.set(agentId, e, "starting", { pulling: true });
      await docker.pull(config.browserImage, signal);
      step();
      imageId = await this.docker("inspect", docker.imageId(config.browserImage));
      if (imageId === undefined)
        throw new BrowserStartError("start_failed", "image missing after pull");
      this.set(agentId, e, "starting");
    }

    step();
    const { storage } = agent;
    const owner = { ownerId: storage.ownerId, ownerRef: storage.ownerRef };
    e.owner = owner;

    const downloadsDir = downloadsDirOf(storage.files);
    // The volumes are the runner's; an existing one is kept, contents and all (spec §8.1).
    const labels = { [LABEL_SERVER]: storage.serverId, [LABEL_WORKLOAD_OF]: storage.ownerId };
    // The profile is the agent's own, on this runner: its labels find it when the agent is terminated or moves
    // (`deleteProfile`), and only on this runner of this server.
    const browserOwner = await runner.identity();
    await this.docker(
      "volume",
      docker.volumeCreate(storage.profile, {
        ...labels,
        ...browserOwnerLabels(browserOwner),
        [LABEL_BROWSER_OF]: agentId,
      }),
    );
    if (storage.files.kind === "volumes") {
      await this.docker("volume", docker.volumeCreate(storage.files.home, labels));
      await this.docker("volume", docker.volumeCreate(storage.files.downloads, labels));
    } else {
      await mkdir(downloadsDir, { recursive: true });
    }

    const proxy = agent.browser.proxy;
    // Named for its profile volume, `brownie-<sid6>-browser-<ref>` (runners spec §11).
    const name = storage.profile;
    step();
    let existing = await this.docker("find", docker.findContainer(name));
    if (existing && existing.labels[LABEL_BROWSER_OF] !== agentId)
      throw new BrowserStartError("foreign_container", "the container isn't this agent's browser");
    if (existing && !isBrowserOf(existing.labels, browserOwner)) {
      // Under this agent's name but another runner's (a former runner of this server on the same Docker, or one made
      // before the labels): a running one is never taken over, nor anything of another server; a stopped one of this
      // server is made again with this runner's labels (they are its identity).
      const server = existing.labels[LABEL_SERVER];
      if (existing.running || (server !== undefined && server !== browserOwner.serverId))
        throw new BrowserStartError(
          "foreign_container",
          "the container is another runner's browser",
        );
      if (o.attachOnly) throw new NotRunning();
      await this.docker("remove", docker.remove(existing.id));
      existing = undefined;
    }
    // A watcher never starts the browser (P11): only a running one is attached, and no network is made for it.
    if (o.attachOnly && !existing?.running) throw new NotRunning();

    // The volumes belong to the agent's own uid; a folder on this machine's drive to the server's.
    const uid = storage.files.kind === "volumes" ? AGENT_UID : this.d.uid;
    const gid = storage.files.kind === "volumes" ? AGENT_GID : this.d.gid;
    const user = `${uid}:${gid}`;
    // The container starts with its network made and held (a Docker agent's own, made first when the agent is
    // stopped, runners spec §11): no stop frees it between the two.
    const { id, token, pin } = await runner.ensure(owner, signal, async (placement) => {
      step();
      const { options, specHash } = browserCreateOptions({
        agentId,
        owner: browserOwner,
        network: placement.network,
        publish: placement.publish,
        imageId,
        storage,
        uid,
        gid,
        tz: config.teamTimezone,
        lang: LANG,
        ...(proxy ? { proxy: { type: proxy.scheme } } : {}),
      });
      let found = existing;
      if (found && !found.running && found.labels[LABEL_SPEC_HASH] !== specHash) {
        // A changed spec applies on the next start, never to a running browser (spec §4.6).
        await this.docker("remove", docker.remove(found.id));
        found = undefined;
      }
      if (found?.running) {
        // Already up (kept across a restart): its forwarder holds the token and certificate it started with.
        const running = await readForwarder(docker, found.id, user);
        if (!running) throw new BrowserStartError("start_failed", "no token for a running browser");
        return { id: found.id, ...running };
      }
      const proxyConf = await this.proxyConf(agentId, proxy);
      // A fresh proxy.conf: whatever change a hold put off is applied.
      e.configSleepOwed = undefined;
      const token = newForwarderToken();
      // A remove or shutdown that came during the lookup must not leave a container behind.
      step();
      let id: string;
      if (found) {
        id = found.id;
        // A stop that freed the network took the container off it (runners spec §11): it joins the one made again,
        // under the same name, so its spec is unchanged.
        if (!(placement.network in (await this.docker("inspect", docker.containerNetworks(id)))))
          await this.docker("network", docker.networkConnect(id, placement.network));
      } else id = await this.docker("create", docker.create(options));
      step();
      await this.docker("start", docker.start(id));
      // The token and proxy.conf go into the container's tmpfs by an exec's stdin (runners spec §11), and the
      // certificate the forwarder made comes back to be pinned. A browser that didn't get them never serves: it goes.
      try {
        const pin = await provisionForwarder(docker, id, {
          user,
          token,
          ...(proxyConf !== undefined ? { proxyConf } : {}),
        });
        return { id, token, pin };
      } catch (err) {
        await this.docker("remove", docker.remove(id, { force: true })).catch(() => {});
        throw err;
      }
    });
    e.containerId = id;

    const forwarder = await this.docker("inspect", runner.forwarder(id));
    if (!forwarder) throw new BrowserStartError("start_failed", "the forwarder has no address");
    const pinned = pinnedForwarder(forwarder, pin);
    const wsPath = await this.pollVersion({ ...pinned, token }, READY_BOUND_MS, signal);
    const endpoint: BrowserEndpoint = { ...pinned, token, wsPath };

    const controller = await this.attachBounded(agentId, endpoint, downloadsDir);
    if (signal.aborted) {
      controller.dispose();
      throw aborted();
    }
    this.dropController(e);
    e.controller = controller;
    controller.onDrop(() => {
      if (e.controller !== controller) return;
      e.controller = undefined;
      e.endpoint = undefined;
      this.closeSockets(agentId);
      void this.afterDrop(docker, agentId, e, id);
    });
    e.endpoint = endpoint;
    this.set(agentId, e, "awake");
    return endpoint;
  }

  /**
   * Spec §10: every start writes `proxy.conf` from the secret's value now (a rotation applies here); none with no
   * proxy. A missing secret or a password tinyproxy can't take fails the start, and the agent is told. The text holds
   * the password: never log it.
   */
  private async proxyConf(
    agentId: string,
    proxy: BrowserConfig["proxy"],
  ): Promise<string | undefined> {
    if (!proxy) return undefined;
    const password =
      proxy.password !== undefined ? await this.d.secrets.valueOf(proxy.password) : undefined;
    const problem: BrowserStartProblem | undefined =
      proxy.password !== undefined && password === undefined
        ? "proxy_secret_missing"
        : password !== undefined && proxyPasswordProblem(password)
          ? "proxy_password_refused"
          : undefined;
    if (problem) return this.proxyRefused(agentId, problem);
    // The schema refuses a proxy the file can't hold, so a `ProxyConfError` here fails the start like any error (its
    // message is constant, never a value).
    return renderProxyConf({
      scheme: proxy.scheme,
      host: proxy.host,
      port: proxy.port,
      ...(proxy.username !== undefined ? { username: proxy.username } : {}),
      ...(password !== undefined ? { password } : {}),
    });
  }

  /** A start that fails on the proxy: the agent is told. */
  private proxyRefused(agentId: string, problem: BrowserStartProblem): never {
    try {
      this.d.onStartProblem?.(agentId, problem);
    } catch (err) {
      this.d.log.error({ agent: agentId, err }, "browser start problem listener failed");
    }
    throw new BrowserStartError("start_failed", problem);
  }

  /**
   * Spec §4.1: a dropped controller's container exited (the last tab closed, a crash) reads sleeping; still running,
   * unreachable. No background reconnect (T15): the next ensureAwake starts or reattaches. A start, attach, sleep or
   * remove since the drop owns the state: the decision waits its turn in the agent's chain (never in the middle of a
   * close), and those bump the epoch when they begin and when they finish.
   */
  private async afterDrop(
    docker: DockerClient,
    agentId: string,
    e: Entry,
    containerId: string,
  ): Promise<void> {
    const epoch = e.epoch;
    const r = await docker.wait(containerId, DROP_WAIT_MS).catch(() => "timeout" as const);
    await this.serial(e, async () => {
      if (e.epoch !== epoch || e.start || e.controller) return;
      if (e.state === "off" || e.state === "unsupported") return;
      if (r === "exited") {
        this.set(agentId, e, "sleeping");
        this.d.log.info({ agent: agentId }, "browser_exited");
      } else {
        this.set(agentId, e, "unreachable");
        this.d.log.warn(
          { agent: agentId, code: "controller_dropped" },
          "browser controller dropped",
        );
      }
      // Keeps the network when the browser still runs (the runner checks), so the timeout case is safe too.
      if (e.runner) await this.stopped(e.runner, agentId, e);
    });
  }

  /** Polls the forwarder's `/json/version` every 50 ms until it answers; returns the browser's WebSocket path. */
  private async pollVersion(
    forwarder: ForwarderAddress & { token: string },
    boundMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    const started = this.clock.now();
    for (;;) {
      if (signal.aborted) throw aborted();
      const wsPath = await versionPath(forwarder);
      if (wsPath) return wsPath;
      if (this.clock.now() - started >= boundMs)
        throw new BrowserStartError("start_failed", "the forwarder never answered");
      await new Promise<void>((resolve) => this.clock.set(resolve, POLL_MS));
    }
  }

  /** Spec §4.3: Browser.close, up to 5 s for the exit, then `docker stop` (logged as browser_close_forced). */
  private async gracefulClose(
    runner: RunnerBrowser,
    agentId: string,
    e: Entry,
    containerId: string,
  ): Promise<void> {
    const docker = runner.docker();
    const controller = e.controller ?? (await this.attachForClose(runner, agentId, containerId));
    if (controller === e.controller) e.controller = undefined; // its drop is expected now
    // Not awaited: Chromium may never answer; the container's exit is what counts.
    controller?.close().catch(() => {});
    const exited = await docker.wait(containerId, CLOSE_WAIT_MS);
    controller?.dispose();
    if (exited === "timeout") {
      this.d.log.warn({ agent: agentId }, "browser_close_forced");
      await this.docker(
        "stop",
        docker.stop(containerId, STOP_SECONDS),
        STOP_SECONDS * 1000 + DOCKER_CALL_MS,
      );
    }
  }

  /** A running browser with no controller (after a restart, or a dropped one): a one-off connection to close it. */
  private async attachForClose(
    runner: RunnerBrowser,
    agentId: string,
    containerId: string,
  ): Promise<BrowserController | undefined> {
    try {
      const agent = await this.d.agentOf(agentId);
      if (!agent) return undefined;
      const files = agent.storage.files;
      const user =
        files.kind === "volumes" ? `${AGENT_UID}:${AGENT_GID}` : `${this.d.uid}:${this.d.gid}`;
      const running = await readForwarder(runner.docker(), containerId, user);
      const address = await this.docker("inspect", runner.forwarder(containerId));
      if (!running || !address) return undefined;
      const forwarder = pinnedForwarder(address, running.pin);
      const { token } = running;
      const wsPath = await versionPath({ ...forwarder, token });
      if (!wsPath) return undefined;
      // Connection only: no brand setup step may cost the graceful close (the cookie flush).
      return await this.attachBounded(
        agentId,
        { ...forwarder, token, wsPath },
        downloadsDirOf(agent.storage.files),
        { closeOnly: true },
      );
    } catch {
      return undefined;
    }
  }

  /** `attach` within ATTACH_BOUND_MS: past it, start_failed, and a late controller is disposed. */
  private attachBounded(
    agentId: string,
    endpoint: BrowserEndpoint,
    downloadsDir: string,
    o: { closeOnly?: boolean } = {},
  ): Promise<BrowserController> {
    const attaching = this.attach(endpoint, {
      downloadsDir,
      log: this.d.log,
      agent: agentId,
      ...(o.closeOnly ? { closeOnly: true } : {}),
    });
    return new Promise((resolve, reject) => {
      let late = false;
      const cancel = this.clock.set(() => {
        late = true;
        reject(new BrowserStartError("start_failed", "the controller never attached"));
      }, ATTACH_BOUND_MS);
      attaching.then(
        (c) => {
          cancel();
          if (late) c.dispose();
          else resolve(c);
        },
        (err: unknown) => {
          cancel();
          reject(err);
        },
      );
    });
  }

  private dropController(e: Entry) {
    const c = e.controller;
    e.controller = undefined;
    e.endpoint = undefined;
    c?.dispose();
  }
}

const aborted = () => new BrowserStartError("start_failed", "start aborted");

/** The forwarder's address, each new stream to it TLS that accepts only the certificate pinned at the start. */
const pinnedForwarder = (f: ForwarderAddress, pin: ForwarderPin): ForwarderAddress => ({
  host: f.host,
  port: f.port,
  connect: async (): Promise<Duplex> => pinnedTls(await f.connect(), pin),
});

/** `attachIfRunning` found no running container: not a failure, the browser is just asleep. */
class NotRunning extends Error {}

/** Rejects when the start is aborted (removed, or the server shutting down). */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(aborted());
    else signal.addEventListener("abort", () => reject(aborted()), { once: true });
  });
}

/** One `/json/version` through the forwarder: the browser's WebSocket path, or undefined when it isn't up. */
async function versionPath(
  forwarder: ForwarderAddress & { token: string },
): Promise<string | undefined> {
  try {
    const body = await fetchJsonVersion(forwarder, 1000);
    if (typeof body.webSocketDebuggerUrl !== "string") return undefined;
    return new URL(body.webSocketDebuggerUrl).pathname;
  } catch {
    return undefined;
  }
}
