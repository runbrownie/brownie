import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ssh2 from "ssh2";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { EventStore } from "../../agents/event-store.ts";
import { checkServerAddress } from "../../agents/start.ts";
import { type DriveClient, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
import { startAgentListener } from "../../mcp/listener.ts";
import { AgentTokens } from "../../mcp/tokens.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { sid6 as sid6Of } from "../../settings/team-settings.ts";
import { serverAddressCheck } from "../checks.ts";
import { fetchHostKey, formatHostKey, SshConnection } from "../connection/ssh.ts";
import { listenerUrlOf } from "../server-url.ts";
import { quietListenerLog } from "../testing/ssh-stand-in.ts";
import type { WorkloadSpec } from "../types.ts";
import { SshHostIsolation } from "./ssh-host.ts";

/**
 * SshHostIsolation on the S3 stand-in (runners plan, S3): the S2 stand-in (a Sysbox container running sshd, user
 * `ubuntu`, never a real host) plus Node 24 and mindmount 0.0.1-rc.1 in /usr/local/bin, `user_allow_other` in its
 * /etc/fuse.conf and `fusermount3`. No harness is installed there: the isolation is driven directly. Run by hand with:
 * - `BROWNIE_SSH_TESTS=1`, `BROWNIE_SSH_HOST` and `BROWNIE_SSH_PORT` (its sshd), `BROWNIE_SSH_CONTAINER` (its name: a
 *   key made for the run is authorized with `docker exec` and taken out at the end);
 * - `apps/cli/dist/bwn.js` built from this branch (`pnpm --filter @brownie/cli build`): the isolation writes it to the
 *   stand-in itself (`~/.brownie/bin/<sid6>/bwn`), so nothing is installed there beforehand;
 * - a real mindmount drive on this machine: `BROWNIE_DRIVE_URL` and `BROWNIE_SECRET_KEY` (trusted by it as issuer
 *   "brownie"), as the drive's own int tests. The stand-in reaches it only through the loopback forward, as in
 *   production.
 */
const enabled =
  process.env.BROWNIE_SSH_TESTS === "1" &&
  !!process.env.BROWNIE_DRIVE_URL &&
  !!process.env.BROWNIE_SECRET_KEY;
const host = process.env.BROWNIE_SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.BROWNIE_SSH_PORT ?? 22);
const container = process.env.BROWNIE_SSH_CONTAINER ?? "";
const AUTHORIZED_KEYS = "/home/ubuntu/.ssh/authorized_keys";
const bwnBundle = fileURLToPath(new URL("../../../../cli/dist/bwn.js", import.meta.url));

describe.skipIf(!enabled)("SshHostIsolation on the stand-in", () => {
  const serverId = randomUUID();
  const sid6 = sid6Of(serverId);
  const runnerId = randomUUID();
  const marker = `brownie-ssh-host-int-${randomUUID()}`;
  // A key made for this run only, never written to disk; its public half is authorized under a unique comment.
  const key = ssh2.utils.generateKeyPairSync("ed25519", { comment: marker });
  let tokens: DriveTokens;
  let drive: DriveClient | undefined;
  const owners = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    ownerId: randomUUID(),
    ownerRef: `int${n}${randomUUID().replaceAll("-", "").slice(0, 8)}`,
  }));
  /** The agents' journals, as the database would keep them. */
  const journals = new Map<string, AgentRecord["runtimeJournal"]>();
  const store = {
    agentByIdSystem: async (id: string) => ({
      driveGeneration: 0,
      runtimeJournal: journals.get(id),
    }),
    listAgents: async () => [],
  } as unknown as Pick<EventStore, "agentByIdSystem" | "listAgents">;
  let dir = "";
  let driveSocket: DriveSocket | undefined;
  let listener: Awaited<ReturnType<typeof startAgentListener>> | undefined;
  let conn: SshConnection;
  let isolation: SshHostIsolation;

  const spec = (o: { ownerId: string; ownerRef: string }): WorkloadSpec => ({
    ...o,
    agentId: o.ownerId,
    dockerInside: "off",
    env: {},
    driveToken: "",
  });
  /** The mountinfo line of a mount at `mountPoint` on the stand-in, if any. */
  const mountLine = async (mountPoint: string) =>
    (await conn.readFile("/proc/self/mountinfo"))
      .split("\n")
      .find((l) => l.split(" ")[4] === mountPoint);

  beforeAll(async () => {
    if (!container) throw new Error("BROWNIE_SSH_CONTAINER names the stand-in's container.");
    const issued = new DriveTokens(driveIssuer(process.env.BROWNIE_SECRET_KEY as string));
    tokens = issued;
    drive = httpDriveClient({
      url: process.env.BROWNIE_DRIVE_URL as string,
      token: (paths) => issued.admin(paths),
    });
    execFileSync("docker", ["exec", "-i", container, "sh", "-c", `cat >> ${AUTHORIZED_KEYS}`], {
      input: `${key.public}\n`,
    });
    for (const o of owners)
      await drive.setAcl(`/agents/${o.ownerRef}`, [
        { principal: `user:${subjectOf(o.ownerId, 0)}`, write: true },
      ]);
    dir = mkdtempSync(path.join(tmpdir(), "bwn-ssh-host-int-"));
    driveSocket = await startDriveSocket({
      socketPath: path.join(dir, "drive.sock"),
      driveUrl: process.env.BROWNIE_DRIVE_URL as string,
    });
    listener = await startAgentListener({
      hosts: [],
      port: 0,
      allowedSources: [],
      socketPath: path.join(dir, "agent.sock"),
      version: "int",
      serverId: async () => serverId,
      tokens: new AgentTokens(),
      isEnded: async () => false,
      mcp: async () => new Response("{}"),
      secrets: async () => ({ ok: true, secrets: [] }),
      gitCredential: async () => undefined,
      harnessHook: () => undefined,
      log: quietListenerLog,
    });
    const drivePath = driveSocket.path;
    const agentPath = listener.socketPath as string;
    const offered = await fetchHostKey({ name: "stand-in", host, port, timeoutMs: 15_000 });
    conn = new SshConnection({
      runner: { id: runnerId, name: "stand-in", host, port, user: "ubuntu" },
      privateKey: () => key.private,
      hostKey: formatHostKey(offered),
      loopback: {
        agent: () => ({ kind: "unix", path: agentPath }),
        drive: () => ({ kind: "unix", path: drivePath }),
      },
      serverSid6: sid6,
    });
    expect(await conn.connect()).toEqual({ state: "ready" });
    expect(conn.tunnelState()).toEqual({ ok: true });
    isolation = new SshHostIsolation({
      connection: conn,
      runnerId,
      machine: "stand-in",
      store,
      tokens,
      mindmountBin: "mindmount",
      installs: {
        harnesses: [
          // No harness is installed on the stand-in: `sleep` stands in for Claude Code in the reap test.
          { id: "claude", bin: "/bin/sleep" },
          { id: "codex", bin: "codex" },
        ],
        user: "ubuntu",
      },
      cliBundle: bwnBundle,
      serverSid6: sid6,
      serverId: async () => serverId,
    });
  });

  afterAll(async () => {
    for (const o of owners) await isolation?.remove(o).catch(() => undefined);
    await conn?.close();
    if (container && /^[0-9a-f]{6}$/.test(sid6))
      execFileSync("docker", [
        "exec",
        container,
        "/bin/rm",
        "-rf",
        `/home/ubuntu/.brownie/run/${sid6}`,
        `/home/ubuntu/.brownie/bin/${sid6}`,
      ]);
    await listener?.close();
    await driveSocket?.close();
    for (const o of owners)
      await drive?.removeFolder(`/agents/${o.ownerRef}`).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (container) {
      execFileSync("docker", [
        "exec",
        container,
        "sh",
        "-c",
        `t=$(mktemp) && { grep -v -F "$1" ${AUTHORIZED_KEYS} || true; } > "$t" && cat "$t" > ${AUTHORIZED_KEYS}; rm -f "$t"`,
        "sh",
        marker,
      ]);
    }
  });

  test("an agent on an SSH Host runner gets its home, its drive mounts as the SSH user and its server-address check passes", async () => {
    const owner = owners[0] as (typeof owners)[number];
    const w = await isolation.ensure(spec(owner), new AbortController().signal);

    expect(w.home).toBe(`${conn.homeDir()}/.brownie/homes/${owner.ownerRef}`);
    expect((await conn.run(["stat", "-c", "%a %U", w.home])).stdout.trim()).toBe("700 ubuntu");
    const line = await mountLine(w.driveRoot);
    expect(line).toContain("fuse.mindmount");
    expect(line).toContain(`user_id=${conn.remoteIds().uid}`);
    // A write as the SSH user lands on the drive.
    const text = `hello ${randomUUID()}`;
    const written = await conn.run(
      ["/bin/sh", "-c", 'printf %s "$2" > "$1"', "sh", `${w.cwd}/hello.txt`, text],
      { timeoutMs: 15_000 },
    );
    expect(written.code).toBe(0);
    await expect
      .poll(
        async () =>
          (await drive?.read(`/agents/${owner.ownerRef}/hello.txt`))?.body.toString("utf8"),
        { timeout: 15_000 },
      )
      .toBe(text);
    // The runner's row, and the start's own check (`bwn status --server-id` as the agent), both reach this server.
    expect(await serverAddressCheck({ isolation }, { serverId, image: "" })).toMatchObject({
      status: "ok",
    });
    await checkServerAddress({ id: runnerId, name: "stand-in", connection: conn, isolation }, w, {
      serverId,
      url: listenerUrlOf(conn.serverEndpoint()),
    });
  });

  test("a process spawned with its ref writes its pid file and the remote reap ends only it", async () => {
    const owner = owners[1] as (typeof owners)[number];
    // Through the isolation, as the runtime starts a harness: only a process it spawned is journaled.
    const ours = isolation.transport(
      {
        ownerId: owner.ownerId,
        ownerRef: owner.ownerRef,
        cwd: "/home/ubuntu",
        driveRoot: "/home/ubuntu",
        home: "/home/ubuntu",
      },
      {
        agentId: owner.ownerId,
        ref: owner.ownerRef,
        cwd: "/home/ubuntu",
        env: { PATH: "/usr/bin:/bin" },
        bin: "claude",
        harness: { id: "claude", permissionMode: "auto" },
        mounts: [],
      },
      ["300"],
    );
    const otherRef = `${owner.ownerRef}x`;
    const other = conn.spawn(["/bin/sleep", "300"], {
      env: { PATH: "/usr/bin:/bin" },
      cwd: "/home/ubuntu",
      ref: otherRef,
    });
    try {
      const pidFile = (ref: string) => `/home/ubuntu/.brownie/run/${ref}.pid`;
      await expect
        .poll(async () => (await conn.run(["test", "-s", pidFile(owner.ownerRef)])).code, {
          timeout: 10_000,
        })
        .toBe(0);
      await expect
        .poll(async () => (await conn.run(["test", "-s", pidFile(otherRef)])).code, {
          timeout: 10_000,
        })
        .toBe(0);
      const otherPid = (await conn.readFile(pidFile(otherRef))).trim();
      const snap = await isolation.snapshot?.(undefined, owner.ownerRef);
      if (!snap) throw new Error("no snapshot");
      expect(snap.proc).toMatchObject({
        pid: Number((await conn.readFile(pidFile(owner.ownerRef))).trim()),
        comm: "sleep",
      });
      journals.set(owner.ownerId, {
        runnerId,
        ...snap,
        tasks: [],
        crons: [],
        takenAt: new Date().toISOString(),
      });

      expect(await isolation.stop(owner, owner.ownerId)).toEqual({ killedProcesses: 1 });

      expect((await ours.exit).code).not.toBe(0);
      expect((await conn.run(["kill", "-0", otherPid])).code).toBe(0);
    } finally {
      await other.terminate();
      await ours.terminate();
    }
  });

  test("remove deletes the home and leaves nothing mounted", async () => {
    const owner = owners[2] as (typeof owners)[number];
    const w = await isolation.ensure(spec(owner), new AbortController().signal);
    expect(await mountLine(w.driveRoot)).toBeDefined();

    await isolation.remove(owner);

    expect((await conn.run(["test", "-e", w.home])).code).toBe(1);
    expect(await mountLine(w.driveRoot)).toBeUndefined();
  });

  test("four agents on one SSH Host runner hold their mounts and harness sessions on extra connections", async () => {
    // Each agent holds two long sessions: its mount and its process (a `sleep` stands in for the harness, which the
    // stand-in doesn't have). Eight at the default cap's long limit of six need a second connection.
    const four = owners.slice(3, 7);
    const procs: ReturnType<SshConnection["spawn"]>[] = [];
    const driveRoots: string[] = [];
    conn.resetChannelPeak();
    try {
      for (const owner of four) {
        const w = await isolation.ensure(spec(owner), new AbortController().signal);
        driveRoots.push(w.driveRoot);
        procs.push(
          conn.spawn(["/bin/sleep", "300"], {
            env: { PATH: "/usr/bin:/bin" },
            cwd: w.cwd,
            ref: owner.ownerRef,
          }),
        );
      }
      const pidFile = (ref: string) => `/home/ubuntu/.brownie/run/${ref}.pid`;
      for (const owner of four)
        await expect
          .poll(async () => (await conn.run(["test", "-s", pidFile(owner.ownerRef)])).code, {
            timeout: 15_000,
          })
          .toBe(0);
      for (const root of driveRoots) expect(await mountLine(root)).toBeDefined();

      const st = conn.channelStats();
      // The PR's measurement.
      console.log(
        JSON.stringify({
          connections: st.connections,
          peakConnections: st.peakConnections,
          peakSessionsPerConnection: st.perConnection.map((c) => c.peakSessions),
          sessionsPerConnection: st.perConnection.map((c) => c.sessions),
          peakQueued: st.perConnection.map((c) => c.peakQueued),
        }),
      );
      expect(st.connections).toBeGreaterThanOrEqual(2);
      expect(st.perConnection.reduce((n, c) => n + c.sessions, 0)).toBeGreaterThanOrEqual(8);
      expect(st.perConnection.every((c) => c.queued === 0)).toBe(true);
    } finally {
      for (const p of procs) await p.terminate();
      for (const owner of four) await isolation.remove(owner).catch(() => undefined);
    }
  });
});
