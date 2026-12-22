import type { RunnerBrowser } from "../runners/types.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import { withTimeout } from "../with-timeout.ts";
import { type BrowserManager, browserErrorCode } from "./manager.ts";
import { isBrowserOf, LABEL_BROWSER_OF } from "./spec.ts";

type ReconcileLog = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
};

/** A runner's listing that hasn't answered within this long fails: the runner is skipped, nothing of it removed. */
const LIST_BOUND_MS = 10_000;

/**
 * What a runner's Docker holds of its browsers: the agents with a container, and those with a profile volume, of this
 * server and this runner only (`isBrowserOf`): another server's, or another runner's on the same Docker, isn't listed.
 */
async function listRunner(
  browser: RunnerBrowser,
): Promise<{ containers: string[]; profiles: string[] }> {
  const docker: DockerClient = browser.docker();
  const [owner, listed, volumes] = await withTimeout(
    Promise.all([
      browser.identity(),
      docker.listByLabel(LABEL_BROWSER_OF),
      docker.listVolumesByLabel(LABEL_BROWSER_OF),
    ]),
    LIST_BOUND_MS,
    `Listing the browsers didn't finish within ${LIST_BOUND_MS / 1000} s.`,
  );
  // A container or volume with an empty label is no agent's: never closed or removed (spec §4.1).
  return {
    containers: listed.flatMap((c) =>
      isBrowserOf(c.labels, owner) ? [c.labels[LABEL_BROWSER_OF] as string] : [],
    ),
    profiles: volumes.flatMap((v) =>
      isBrowserOf(v.labels, owner) ? [v.labels[LABEL_BROWSER_OF] as string] : [],
    ),
  };
}

/**
 * The browsers' reconcile (spec §4.6, runners spec §11), on each runner's own Docker, for every container labelled
 * `browser-of` with this server and that runner (another runner's on the same Docker is that runner's to reconcile,
 * and every remove and delete below goes to the runner it was listed on). At boot (`when: "boot"`, the default) it runs after the takeover reconcile and before any agent wakes:
 * - the agent unknown to this server: left alone, like agent containers (another server on the same Docker host may
 *   own it);
 * - the agent terminated or archived, or its Browser setting off: graceful close (if running), then remove. A terminated
 *   agent's profile volume is deleted too; an archived agent (it can come back) and a Browser setting turned off keep it;
 * - an open handoff request: left running; the controller reattaches lazily (`ensureAwake` or a watcher's
 *   `attachIfRunning`);
 * - otherwise (every agent is hibernated at boot): graceful close, then stopped.
 *
 * Then every profile volume (labelled `browser-of`) whose agent is terminated is deleted: a terminate whose own delete
 * failed, or that came while the server was down.
 *
 * A runner whose Docker can't be listed (unreachable, or none) is skipped and logged, never taken for empty: nothing
 * of it is closed or removed, and it is reconciled when it turns ready again (`when: "ready"`), where only the
 * removals run (its agents may be awake by then). Runners sharing one Docker (this machine's Host and Docker) each list
 * their own browsers on it. Agents are reconciled in parallel; one agent's failure is logged and never stops the others or the boot.
 * Returns the runners skipped.
 */
export async function reconcileBrowsers(d: {
  /** Each runner, with its Isolation's browser (none where it has no browser). */
  runners: readonly { name: string; isolation: { browser?: RunnerBrowser } }[];
  manager: BrowserManager;
  agents: {
    stateOf(agentId: string): Promise<"live" | "archived" | "terminated" | "unknown">;
    browserOn(agentId: string): Promise<boolean>;
    requestOpen(agentId: string): Promise<boolean>;
  };
  log?: ReconcileLog;
  when?: "boot" | "ready";
}): Promise<{ skipped: string[] }> {
  // Each agent's runners: those its browser containers, and those its profiles, were listed on.
  const ids = new Map<string, RunnerBrowser[]>();
  const profileIds = new Map<string, RunnerBrowser[]>();
  const add = (m: Map<string, RunnerBrowser[]>, id: string, browser: RunnerBrowser) => {
    const on = m.get(id) ?? [];
    if (!on.includes(browser)) on.push(browser);
    m.set(id, on);
  };
  const skipped: string[] = [];
  await Promise.all(
    d.runners.map(async (runner) => {
      const browser = runner.isolation.browser;
      if (!browser) return;
      try {
        const found = await listRunner(browser);
        for (const id of found.containers) add(ids, id, browser);
        for (const id of found.profiles) add(profileIds, id, browser);
      } catch (err) {
        skipped.push(runner.name);
        d.log?.warn(
          { runner: runner.name, code: browserErrorCode(err) },
          "a runner's Docker couldn't be listed; its browsers were not checked, and are when it is ready again",
        );
      }
    }),
  );
  const boot = (d.when ?? "boot") === "boot";
  await Promise.all(
    [...ids].map(async ([agentId, on]) => {
      try {
        const state = await d.agents.stateOf(agentId);
        if (state === "unknown") return;
        if (state !== "live" || !(await d.agents.browserOn(agentId))) {
          for (const runner of on) {
            await d.manager.remove(agentId, "boot", { runner });
            // A terminated agent's profile goes with it; an archived agent and a Browser setting turned off keep it.
            if (state === "terminated") await d.manager.deleteProfile(agentId, { runner });
          }
          return;
        }
        if (!boot || (await d.agents.requestOpen(agentId))) return;
        await d.manager.sleep(agentId, "boot");
      } catch (err) {
        d.log?.warn(
          { agent: agentId, code: browserErrorCode(err) },
          "reconciling a browser failed",
        );
      }
    }),
  );
  // Profiles with no container left: only a terminated agent's go.
  await Promise.all(
    [...profileIds]
      .map(([id, on]) => [id, on.filter((r) => !ids.get(id)?.includes(r))] as const)
      .filter(([, on]) => on.length > 0)
      .map(async ([agentId, on]) => {
        try {
          if ((await d.agents.stateOf(agentId)) === "terminated")
            for (const runner of on) await d.manager.deleteProfile(agentId, { runner });
        } catch (err) {
          d.log?.warn(
            { agent: agentId, code: browserErrorCode(err) },
            "reconciling a browser profile failed",
          );
        }
      }),
  );
  return { skipped };
}

/**
 * The clean shutdown (spec §4.6), after the agents hibernate: every awake browser is closed gracefully, in parallel,
 * except one with an open handoff request, which stays running across the restart (D-T5). A failure is logged with the
 * agent and its code, and never stops the others.
 */
export async function closeBrowsersForShutdown(
  manager: BrowserManager,
  requestOpen: (id: string) => boolean,
  log?: ReconcileLog,
): Promise<void> {
  await Promise.all(
    manager
      .active()
      .filter((id) => !requestOpen(id))
      .map((id) =>
        manager
          .sleep(id, "shutdown")
          .catch((err) =>
            log?.warn(
              { agent: id, code: browserErrorCode(err) },
              "closing a browser at shutdown failed",
            ),
          ),
      ),
  );
}
