import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { driveIssuer } from "../drive/issuer.ts";
import { DriveTokens } from "../drive/tokens.ts";
import { AGENT_RELAY_URL, driveNetworkName, relayName } from "./isolation/docker/relay.ts";
import {
  answersAgent,
  driveTokenHeader,
  driveTokensSeen,
  plantDriveTokens,
} from "./testing/drive-boundary.ts";
import { type StandIn, standInEnv, startStandIn } from "./testing/ssh-stand-in.ts";
import type { Workload } from "./types.ts";

/**
 * `drive-boundary.int.test.ts` on an SSH Docker runner, against the stand-in remote (`testing/ssh-stand-in.ts` says what
 * it is and the env it needs). Run by hand (CI has no Sysbox).
 */
describe.skipIf(!standInEnv.enabled)("an SSH Docker agent and the drive's token and API", () => {
  const owner = { ownerId: randomUUID(), ownerRef: `it${randomBytes(4).toString("hex")}` };
  let standIn: StandIn;
  let workload: Workload;

  const asAgent = (cmd: string) =>
    standIn.isolation.runAsAgent(workload, ["/bin/sh", "-c", cmd], { env: {}, timeoutMs: 110_000 });
  /** A command on the runner's machine. Never a sync call: the drive's tunnel runs in this process. */
  const onRunner = async (...cmd: string[]) =>
    (await promisify(execFile)("docker", ["exec", standInEnv.container, ...cmd])).stdout.trim();
  const sidecar = () => `${standInEnv.prefix}-${standIn.sid6}-mount-${owner.ownerRef}`;

  beforeAll(async () => {
    standIn = await startStandIn({ owners: [owner] });
    standIn.hosts.acquire(owner.ownerId, owner.ownerId);
    workload = await standIn.isolation.ensure(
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
  }, 240_000);

  afterAll(async () => {
    await standIn?.close();
  }, 180_000);

  test("the agent finds no drive token in files, nor in the environment or command line of a process", async () => {
    const header = driveTokenHeader(
      new DriveTokens(driveIssuer(process.env.BROWNIE_SECRET_KEY as string)),
    );
    expect(
      await onRunner("docker", "exec", sidecar(), "/bin/grep", "-c", header, "/run/mm/token"),
    ).toBe("1");
    expect(await driveTokensSeen(asAgent, header)).toEqual([]);
    // The search does find one in each kind of place it looks.
    const planted = await plantDriveTokens(asAgent, header);
    expect((await driveTokensSeen(asAgent, header)).sort()).toEqual(planted.sort());
  }, 240_000);

  test("the agent can't reach the drive's API at any IPv4 address of the runner, the relay or the mount", async () => {
    const others = (await onRunner("docker", "ps", "--format", "{{.Names}}"))
      .split("\n")
      .filter((n) => n.startsWith(`${standInEnv.prefix}-${standIn.sid6}-`))
      .filter((n) => n !== `${standInEnv.prefix}-${standIn.sid6}-${owner.ownerRef}`);
    const ips = new Set(
      (
        await onRunner(
          "docker",
          "inspect",
          "--format",
          "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.Gateway}} {{end}}",
          ...others,
        )
      ).split(/\s+/),
    );
    for (const ip of (await onRunner("hostname", "-I")).split(/\s+/))
      if (!ip.includes(":")) ips.add(ip);
    ips.delete("");
    const relay = relayName(standIn.sid6, standInEnv.prefix);
    expect(others.sort()).toEqual([relay, sidecar()].sort());
    const relayIp = await onRunner(
      "docker",
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${driveNetworkName(standIn.sid6, standInEnv.prefix)}").IPAddress}}`,
      relay,
    );
    expect(relayIp).toMatch(/^[\d.]+$/);
    expect([...ips]).toContain(relayIp);
    const port = new URL(process.env.BROWNIE_DRIVE_URL as string).port;
    const hostsTried = [...ips, "drive", "brownie", "host.docker.internal", "172.17.0.1"];
    // Brownie's own listener answers the same probe through the relay, so these are refusals.
    expect(
      await answersAgent(asAgent, hostsTried, [7070, port], `${AGENT_RELAY_URL}/ready`),
    ).toEqual([]);
    // The drive does answer its mount there: the refusals are the agent's.
    expect(
      await onRunner(
        "docker",
        "exec",
        sidecar(),
        "/bin/grep",
        "-x",
        "reachable: yes",
        "/mnt/shared/fs/.mindmount/status",
      ),
    ).toBe("reachable: yes");
  }, 120_000);
});
