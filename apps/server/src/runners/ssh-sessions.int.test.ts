import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import { fetchJsonVersion } from "../browser/cdp-client.ts";
import { type BrowserEndpoint, BrowserManager } from "../browser/manager.ts";
import { BROWNIE_IMAGE_TAG } from "../version.ts";
import { DEFAULT_SSH_MAX_SESSIONS } from "./connection/channel-gate.ts";
import { AGENT_RELAY_URL } from "./isolation/docker/relay.ts";
import {
  type StandIn,
  type StandInOwner,
  standInEnv,
  startStandIn,
} from "./testing/ssh-stand-in.ts";
import type { Workload } from "./types.ts";

/**
 * OpenSSH's session limit, measured (plan S2 Task 3): three agents on the stand-in (`testing/ssh-stand-in.ts`, its
 * sshd at the default `MaxSessions` 10), each with a browser, through a start, a turn with tool calls and a stop,
 * recording the connection's channel peaks (`channelStats`) in each phase: once uncapped (to see the natural peak) and
 * once with the default cap. Prints a markdown table for the PR. Run by hand, as `ssh-docker.int.test.ts`, with the
 * browser image built from `images/browser` loaded on the stand-in (`BROWNIE_TEST_BROWSER_IMAGE`; default the app's
 * default browser image). Everything it creates on the stand-in is removed afterwards.
 */
const BROWSER_IMAGE =
  process.env.BROWNIE_TEST_BROWSER_IMAGE ??
  `ghcr.io/runbrownie/brownie/browser:${BROWNIE_IMAGE_TAG}`;
/** A cap no load here reaches: the natural peak. */
const UNCAPPED = 1000;
const AGENTS = 3;

type Row = {
  cap: string;
  phase: "start" | "turn" | "stop";
  peak: number;
  peakSessions: number;
  peakQueued: number;
  peakTunnel: number;
  ms: number;
  failed?: string;
};

/** Runs one phase from fresh peaks, recording them and how long it took; a failure is recorded, not thrown. */
async function phase(
  s: StandIn,
  cap: string,
  name: Row["phase"],
  rows: Row[],
  fn: () => Promise<unknown>,
): Promise<void> {
  s.conn.resetChannelPeak();
  const t0 = Date.now();
  let failed: string | undefined;
  try {
    await fn();
  } catch (err) {
    failed = (err as Error).message;
  }
  const st = s.conn.channelStats();
  rows.push({
    cap,
    phase: name,
    peak: st.peak,
    peakSessions: st.peakSessions,
    peakQueued: st.peakQueued,
    peakTunnel: st.peakTunnel,
    ms: Date.now() - t0,
    ...(failed ? { failed } : {}),
  });
}

/** One run: three agents and their browsers through the three phases on a connection capped at `cap`. */
async function measure(cap: number, label: string, rows: Row[]): Promise<void> {
  const owners: StandInOwner[] = Array.from({ length: AGENTS }, () => ({
    ownerId: randomUUID(),
    ownerRef: `ch${randomBytes(4).toString("hex")}`,
  }));
  const s = await startStandIn({ owners, maxSessions: cap });
  try {
    const browsers = new BrowserManager({
      config: { browserImage: BROWSER_IMAGE, teamTimezone: "UTC" },
      // A start on the stand-in (Chromium in a Sysbox container) may take longer than an agent's bound.
      startBoundMs: 120_000,
      uid: 1000,
      gid: 1000,
      // Each agent is awake for the whole run: nothing sleeps its browser but the stop.
      holds: { agentAwake: () => true, takenOver: () => false, requestOpen: () => false },
      agentOf: async (id) => {
        const owner = owners.find((o) => o.ownerId === id);
        if (!owner) return undefined;
        const names = await s.containers.names(owner.ownerRef);
        return {
          ref: owner.ownerRef,
          runnerName: "stand-in",
          storage: {
            serverId: s.serverId,
            ownerId: owner.ownerId,
            ownerRef: owner.ownerRef,
            profile: names.browser,
            files: { kind: "volumes", home: names.home, downloads: names.downloads },
          },
          browser: { enabled: true },
          runner: s.isolation.browser,
        };
      },
      secrets: { valueOf: async () => undefined },
      log: Fastify({ logger: { level: "silent" } }).log,
    });
    const workloads = new Map<string, Workload>();
    const endpoints = new Map<string, BrowserEndpoint>();

    // Start: each agent's workload (container, sidecar, relay, mount), then its browser, all three at once.
    await phase(s, label, "start", rows, () =>
      Promise.all(
        owners.map(async (owner) => {
          s.hosts.acquire(owner.ownerId, owner.ownerId);
          const w = await s.isolation.ensure(
            {
              ...owner,
              agentId: owner.ownerId,
              image: standInEnv.baseImage,
              dockerInside: "off",
              env: {},
              driveToken: "",
            },
            AbortSignal.timeout(180_000),
          );
          workloads.set(owner.ownerId, w);
          endpoints.set(owner.ownerId, await browsers.ensureAwake(owner.ownerId, "agent"));
        }),
      ),
    );

    // A turn: the harness's hijacked exec held open, and while it runs three tool calls at once (Brownie through the
    // tunnel, the drive, a shell) and one through the browser's forwarder (a new pinned stream, as a CDP client).
    await phase(s, label, "turn", rows, () =>
      Promise.all(
        owners.map(async (owner) => {
          const w = workloads.get(owner.ownerId);
          if (!w?.containerId) throw new Error("no workload");
          const docker = s.conn.docker();
          if (!docker) throw new Error("no docker");
          const harness = await docker.execStream(w.containerId, {
            cmd: ["/bin/sh", "-c", 'while read -r l; do echo "$l"; done'],
            user: "1000",
            workdir: w.home,
            env: ["PATH=/usr/bin:/bin"],
          });
          const lines = createInterface({ input: harness.stdout });
          const echoed = new Promise<string>((r) => lines.once("line", r));
          harness.stdin.write("turn\n");
          expect(await echoed).toBe("turn");
          const calls = await Promise.all([
            s.isolation.runAsAgent(
              w,
              [s.isolation.paths(owner.ownerRef).bwn, "status", "--server-id", s.serverId],
              { env: { BROWNIE_URL: AGENT_RELAY_URL }, timeoutMs: 60_000 },
            ),
            s.isolation.runAsAgent(w, ["/bin/ls", "/home/agent/brownie"], {
              env: {},
              timeoutMs: 60_000,
            }),
            s.isolation.runAsAgent(w, ["/bin/sh", "-c", "echo tool"], {
              env: {},
              timeoutMs: 60_000,
            }),
          ]);
          for (const c of calls) expect(c.code, c.stdout).toBe(0);
          const endpoint = endpoints.get(owner.ownerId);
          if (endpoint) await fetchJsonVersion(endpoint, 30_000);
          harness.closeStdin();
          await harness.exit;
          lines.close();
        }),
      ),
    );

    // Stop: each browser removed and each workload stopped, all three at once.
    await phase(s, label, "stop", rows, () =>
      Promise.all(
        owners.map(async (owner) => {
          await browsers.remove(owner.ownerId, "ended", { runner: s.isolation.browser });
          await s.isolation.stop(owner, owner.ownerId);
        }),
      ),
    );
  } finally {
    await s.close();
  }
}

const table = (rows: Row[]) =>
  [
    "| cap | phase | peak channels | peak exec sessions | peak queued | peak tunnel streams | ms | |",
    "|---|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.cap} | ${r.phase} | ${r.peak} | ${r.peakSessions} | ${r.peakQueued} | ${r.peakTunnel} | ${r.ms} | ${r.failed ? `failed: ${r.failed}` : ""} |`,
    ),
  ].join("\n");

describe.skipIf(!standInEnv.enabled)("SSH channels on the stand-in (measurement)", () => {
  test("three agents with browsers through a start, a turn and a stop, uncapped and at the default cap", async () => {
    const rows: Row[] = [];
    await measure(UNCAPPED, "none", rows);
    await measure(DEFAULT_SSH_MAX_SESSIONS, String(DEFAULT_SSH_MAX_SESSIONS), rows);
    console.log(
      `\nSSH channels, ${AGENTS} agents with browsers (stand-in, MaxSessions 10):\n${table(rows)}\n`,
    );
    expect(rows.filter((r) => r.failed)).toEqual([]);
  }, 520_000);
});
