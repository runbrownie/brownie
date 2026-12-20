import { beforeEach, expect, test } from "vitest";
import { NO_SERVER, WRONG_SERVER } from "../agents/start.ts";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { serverAddressCheck } from "./checks.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import { DockerIsolation } from "./isolation/docker.ts";
import { HostIsolation } from "./isolation/host.ts";
import { createFakeRunner, FakeConnection } from "./testing/fake-runner.ts";
import { memoryWorkloadSubnets } from "./testing/memory-subnets.ts";
import type { Runner } from "./types.ts";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const IMAGE = "brownie-base:dev";
const d = { serverId: TEST_SERVER_ID, image: IMAGE };

let docker: FakeDockerClient;
let subnets: ReturnType<typeof memoryWorkloadSubnets>;
let runner: Runner;

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
  docker.images.set("relay:test", { id: "sha256:relay", labels: {} });
  subnets = memoryWorkloadSubnets();
  const connection = new FakeConnection({ docker });
  const isolation = new DockerIsolation({
    connection,
    containers: new ContainerManager({
      docker,
      log,
      serverId: testServerId,
      imageLabels: testImageLabels,
    }),
    hosts: new WorkspaceHosts(),
    refOf: async () => undefined,
    subnets,
    transport: { commOf: () => "claude", binOf: () => "claude" },
    log,
    relay: {
      image: "relay:test",
      driveSocket: "/nonexistent/drive.sock",
      drivePort: 7070,
      agentSocket: "/nonexistent/agent.sock",
      agentPort: () => 3001,
      serverUid: 1000,
      serverGid: 1000,
    },
  });
  runner = { id: "r1", name: "this-machine-docker", connection, isolation };
});

const throwaway = () =>
  docker.calls.find((c) => c.op === "runToExit")?.args[0] as ContainerCreateOptions | undefined;

test("a Docker runner's probe runs bwn in a hardened throwaway on a probe network through the relay", async () => {
  expect(await serverAddressCheck(runner, d)).toEqual({
    id: "server-address",
    status: "ok",
    title: "Server address",
  });
  const probe = throwaway();
  expect(probe).toMatchObject({
    Image: IMAGE,
    User: "1000:1000",
    Cmd: ["/usr/local/bin/bwn", "status", "--server-id", TEST_SERVER_ID],
    HostConfig: {
      NetworkMode: "brownie-abc123-net-probe",
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
    },
  });
  expect(probe?.Env).toContain("BROWNIE_URL=http://brownie:7000");
  // The probe network has its own /28 and the relay joined it with the agents' alias, before the probe ran.
  const created = docker.calls.find(
    (c) => c.op === "networkCreate" && c.args[0] === "brownie-abc123-net-probe",
  );
  expect((created?.args[1] as { subnet?: string } | undefined)?.subnet).toMatch(
    /^10\.213\.0\.\d+\/28$/,
  );
  const ops = docker.calls.map((c) => c.op);
  expect(ops.indexOf("networkConnect")).toBeLessThan(ops.indexOf("runToExit"));
  // Cleaned up: the relay left, the network is gone, its /28 is free.
  expect(ops.indexOf("networkDisconnect")).toBeGreaterThan(ops.indexOf("runToExit"));
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
});

test("a probe that finds another server fails the row with the different-server message", async () => {
  docker.helperRun = () => ({ code: 2 });
  expect(await serverAddressCheck(runner, d)).toEqual({
    id: "server-address",
    status: "failed",
    title: `${WRONG_SERVER}.`,
    fix: "Check the server address below.",
  });
  // Even a failed probe leaves nothing behind.
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
});

test("a probe with no answer, or one that couldn't run, fails the row with the can't-reach message", async () => {
  docker.helperRun = () => ({ code: 1 });
  expect(await serverAddressCheck(runner, d)).toMatchObject({
    status: "failed",
    title: `${NO_SERVER}.`,
  });
  // Docker failed the probe container: the probe couldn't run, which reads as no answer.
  docker.helperRun = () => {
    throw new Error("the daemon hung up");
  };
  expect(await serverAddressCheck(runner, d)).toMatchObject({ title: `${NO_SERVER}.` });
  expect(subnets.held.size).toBe(0);
});

test("a Host runner's probe is a curl through the connection to the address its agents use", async () => {
  const runs: string[][] = [];
  let answer = JSON.stringify({ version: "1", serverId: TEST_SERVER_ID });
  const connection = new FakeConnection({
    endpoint: { kind: "tcp", host: "127.0.0.1", port: 3001 },
    onRun: (cmd) => {
      runs.push(cmd);
      return { code: 0, stdout: answer, stderr: "" };
    },
  });
  const isolation = new HostIsolation({
    connection,
    store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
    bwnDir: "/nonexistent/bin",
    drive: {
      url: "http://127.0.0.1:7070",
      tokens: { workload: () => "t" },
      mindmountBin: "/nonexistent/mindmount",
    },
  });
  const host: Runner = { id: "r2", name: "this-machine-host", connection, isolation };
  expect((await serverAddressCheck(host, d)).status).toBe("ok");
  expect(runs[0]?.[0]).toBe("/usr/bin/curl");
  expect(runs[0]?.at(-1)).toBe("http://127.0.0.1:3001/api/status");
  answer = JSON.stringify({ version: "1", serverId: "another" });
  expect(await serverAddressCheck(host, d)).toMatchObject({ title: `${WRONG_SERVER}.` });
  answer = "not json";
  expect(await serverAddressCheck(host, d)).toMatchObject({ title: `${NO_SERVER}.` });
});

test("the row maps what the isolation answers, and a probe that throws reads as no answer", async () => {
  const fake = createFakeRunner({ isolation: "docker", name: "r" });
  expect((await serverAddressCheck(fake, d)).status).toBe("ok");
  fake.isolation.serverProbe = "different";
  expect(await serverAddressCheck(fake, d)).toMatchObject({ title: `${WRONG_SERVER}.` });
  fake.isolation.serverProbe = new Error("boom");
  expect(await serverAddressCheck(fake, d)).toMatchObject({ title: `${NO_SERVER}.` });
});
