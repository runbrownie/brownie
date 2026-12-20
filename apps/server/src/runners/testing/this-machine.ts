import path from "node:path";
import { THIS_MACHINE_DOCKER, THIS_MACHINE_HOST } from "@brownie/shared";
import { HOST_RUNNERS_OFF } from "../../config.ts";
import type { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { ThisMachineConnection } from "../connection/this-machine.ts";
import type { WorkloadSubnets } from "../isolation/docker/networks.ts";
import { DockerIsolation } from "../isolation/docker.ts";
import { HostIsolation } from "../isolation/host.ts";
import { NO_DOCKER_ENGINE, RunnerRegistry } from "../registry.ts";
import { fakeFusermount, fakeMindmount, fakeMountState } from "./fake-mindmount.ts";
import { createFakeRunner, type FakeRunner } from "./fake-runner.ts";
import { memoryWorkloadSubnets } from "./memory-subnets.ts";

/**
 * This machine's two runners as fakes, in a registry with no rows behind it (a test's): This machine (Docker) and This
 * machine (Host), each unavailable when its precondition, read live, is off. `runners` gives the fakes, to drop a
 * connection (`connection.setState`) or read what the isolation was asked.
 */
export function thisMachineTestRunners(
  o: {
    allowHostRunners?: () => boolean;
    dockerAnswers?: () => boolean;
    /** The agent listener's port the Connection gives Host agents (`serverEndpoint`); 0 by default. */
    agentPort?: number;
  } = {},
): RunnerRegistry & { fakes: { docker: FakeRunner; host: FakeRunner } } {
  const connection =
    o.agentPort === undefined
      ? undefined
      : { endpoint: { kind: "tcp" as const, host: "127.0.0.1", port: o.agentPort } };
  const docker = createFakeRunner({
    isolation: "docker",
    name: THIS_MACHINE_DOCKER,
    ...(connection ? { connection } : {}),
  });
  const host = createFakeRunner({
    isolation: "host",
    name: THIS_MACHINE_HOST,
    ...(connection ? { connection } : {}),
  });
  const registry = RunnerRegistry.fixed([
    {
      runner: docker,
      unavailable: () => ((o.dockerAnswers?.() ?? true) ? undefined : NO_DOCKER_ENGINE),
    },
    {
      runner: host,
      unavailable: () => ((o.allowHostRunners?.() ?? true) ? undefined : HOST_RUNNERS_OFF),
    },
  ]);
  return Object.assign(registry, { fakes: { docker, host } });
}

/**
 * This machine's two runners as `buildApp` makes them, over a test's Docker client (a fake daemon): the real Docker
 * isolation over the given ContainerManager and workspace counts, and the real Host isolation, which journals no
 * process (a test's harness pids aren't ours to signal) and mounts the drive with a fake `mindmount` in the test's home.
 */
export function thisMachineRealRunners(o: {
  docker: DockerClient;
  containers: ContainerManager;
  hosts: WorkspaceHosts;
  store: ConstructorParameters<typeof HostIsolation>[0]["store"];
  /** The test's home: the Host user's home its runner mounts the drive in (with a fake `mindmount`). */
  home: string;
  refOf: (ownerId: string) => Promise<string | undefined>;
  /** The harness binary inside the image. */
  dockerBin: string;
  ownerOf?: (agentId: string) => { id: string; ref: string } | undefined;
  /** The Docker runner's /28 ledger; an in-memory one of its own by default. */
  subnets?: WorkloadSubnets;
}): RunnerRegistry {
  const connection = new ThisMachineConnection({ docker: o.docker, agentPort: () => 0 });
  const mm = fakeMindmount(path.join(o.home, ".fake-mindmount"));
  return RunnerRegistry.fixed([
    {
      runner: {
        id: "00000000-0000-4000-8000-0000000000d1",
        name: THIS_MACHINE_DOCKER,
        connection,
        isolation: new DockerIsolation({
          connection,
          containers: o.containers,
          hosts: o.hosts,
          refOf: o.refOf,
          runnerId: async () => "00000000-0000-4000-8000-0000000000d1",
          subnets: o.subnets ?? memoryWorkloadSubnets(),
          transport: {
            commOf: () => "claude",
            binOf: () => o.dockerBin,
            ...(o.ownerOf ? { ownerOf: o.ownerOf } : {}),
          },
        }),
      },
    },
    {
      runner: {
        id: "00000000-0000-4000-8000-0000000000a1",
        name: THIS_MACHINE_HOST,
        connection,
        isolation: new HostIsolation({
          connection,
          store: o.store,
          home: o.home,
          bwnDir: path.join(o.home, "bin"),
          drive: {
            url: "http://127.0.0.1:7070",
            tokens: { workload: (id) => `tok:${id}` },
            mindmountBin: mm,
          },
          mountState: fakeMountState(mm),
          fusermountBin: fakeFusermount(mm),
          trackProcesses: false,
        }),
      },
    },
  ]);
}
