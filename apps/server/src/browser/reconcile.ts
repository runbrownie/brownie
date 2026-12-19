import type { DockerClient } from "../runtime/docker/client.ts";
import { type BrowserManager, browserErrorCode } from "./manager.ts";
import { LABEL_BROWSER_OF } from "./spec.ts";

type ReconcileLog = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
};

/**
 * Boot reconcile (spec §4.6), for every container labelled `browser-of`, after the takeover reconcile and before any
 * agent wakes:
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
 * Agents are reconciled in parallel; one agent's failure is logged and never stops the others or the boot. Unreachable
 * Docker is logged too: a server without Docker has no browsers.
 */
export async function reconcileBrowsers(d: {
  docker: DockerClient;
  manager: BrowserManager;
  agents: {
    stateOf(agentId: string): Promise<"live" | "archived" | "terminated" | "unknown">;
    browserOn(agentId: string): Promise<boolean>;
    requestOpen(agentId: string): Promise<boolean>;
  };
  log?: ReconcileLog;
}): Promise<void> {
  let ids: string[];
  let profiles: string[];
  try {
    const listed = await d.docker.listByLabel(LABEL_BROWSER_OF);
    // A container with an empty label is no agent's: never closed or removed (spec §4.1).
    ids = [...new Set(listed.flatMap((c) => c.labels[LABEL_BROWSER_OF] || []))];
    const volumes = await d.docker.listVolumesByLabel(LABEL_BROWSER_OF);
    profiles = [...new Set(volumes.flatMap((v) => v.labels[LABEL_BROWSER_OF] || []))].filter(
      (id) => !ids.includes(id),
    );
  } catch (err) {
    d.log?.info(
      { code: browserErrorCode(err) },
      "Docker isn't reachable; browser containers were not checked",
    );
    return;
  }
  await Promise.all(
    ids.map(async (agentId) => {
      try {
        const state = await d.agents.stateOf(agentId);
        if (state === "unknown") return;
        if (state !== "live" || !(await d.agents.browserOn(agentId))) {
          await d.manager.remove(agentId, "boot");
          // A terminated agent's profile goes with it; an archived agent and a Browser setting turned off keep it.
          if (state === "terminated") await d.manager.deleteProfile(agentId);
          return;
        }
        if (await d.agents.requestOpen(agentId)) return;
        await d.manager.sleep(agentId, "boot");
      } catch (err) {
        d.log?.warn(
          { agent: agentId, code: browserErrorCode(err) },
          "reconciling a browser at boot failed",
        );
      }
    }),
  );
  // Profiles with no container left: only a terminated agent's go.
  await Promise.all(
    profiles.map(async (agentId) => {
      try {
        if ((await d.agents.stateOf(agentId)) === "terminated")
          await d.manager.deleteProfile(agentId);
      } catch (err) {
        d.log?.warn(
          { agent: agentId, code: browserErrorCode(err) },
          "reconciling a browser profile at boot failed",
        );
      }
    }),
  );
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
