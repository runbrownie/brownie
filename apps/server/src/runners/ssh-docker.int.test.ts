import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AGENT_RELAY_URL } from "./isolation/docker/relay.ts";
import type { DockerIsolation } from "./isolation/docker.ts";
import { type StandIn, standInEnv, startStandIn } from "./testing/ssh-stand-in.ts";
import type { Workload } from "./types.ts";

/**
 * An agent on an SSH Docker runner end to end (runners spec §13, plan S2), against the stand-in remote
 * (`testing/ssh-stand-in.ts` says what it is and the env it needs). Run by hand (CI has no Sysbox). Everything it
 * creates on the stand-in is removed afterwards.
 */
describe.skipIf(!standInEnv.enabled)("an agent on an SSH Docker runner (the stand-in)", () => {
  const owner = { ownerId: randomUUID(), ownerRef: `it${randomBytes(4).toString("hex")}` };
  let standIn: StandIn | undefined;
  let isolation: DockerIsolation;
  let serverId = "";
  let workload: Workload;

  beforeAll(async () => {
    standIn = await startStandIn({ owners: [owner] });
    isolation = standIn.isolation;
    serverId = standIn.serverId;
  }, 180_000);

  afterAll(async () => {
    await standIn?.close();
  }, 180_000);

  test("an agent on an SSH Docker runner starts, its drive mounts and its server-address check passes", async () => {
    const { hosts, drive } = standIn as StandIn;
    hosts.acquire(owner.ownerId, owner.ownerId);
    workload = await isolation.ensure(
      {
        ...owner,
        agentId: owner.ownerId,
        image: standInEnv.baseImage,
        dockerInside: "off",
        env: {},
        driveToken: "",
      },
      AbortSignal.timeout(120_000),
    );

    // The start's server-address check, as the agent: Brownie answers through the relay and the reverse tunnel.
    const status = await isolation.runAsAgent(
      workload,
      [isolation.paths(owner.ownerRef).bwn, "status", "--server-id", serverId],
      { env: { BROWNIE_URL: AGENT_RELAY_URL }, timeoutMs: 15_000 },
    );
    expect(status.code, status.stdout).toBe(0);
    expect(status.stdout).toContain(serverId);

    // The drive is mounted in the agent's home, its own folder writable, and the write reaches the drive.
    const listed = await isolation.runAsAgent(workload, ["/bin/ls", "/home/agent/brownie"], {
      env: {},
      timeoutMs: 15_000,
    });
    expect(listed.code, listed.stdout).toBe(0);
    const wrote = await isolation.runAsAgent(
      workload,
      ["/bin/sh", "-c", `echo hello > /home/agent/brownie/agents/${owner.ownerRef}/x`],
      { env: {}, timeoutMs: 15_000 },
    );
    expect(wrote.code, wrote.stdout).toBe(0);
    await expect
      .poll(async () => (await drive.read(`/agents/${owner.ownerRef}/x`))?.body.toString() ?? "", {
        timeout: 15_000,
      })
      .toBe("hello\n");

    // The runner's checks: connected, Linux, Docker, the tunnel, and the server address through the relay.
    const rows = await isolation.check();
    for (const id of ["connection", "linux", "docker", "ssh_forwarding", "server_address"])
      expect(
        rows.find((r) => r.id === id),
        id,
      ).toMatchObject({ status: "ok" });
  }, 300_000);
});
