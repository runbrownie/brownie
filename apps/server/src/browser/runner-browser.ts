import type {
  BrowserOwner,
  BrowserPlacement,
  BrowserSupport,
  ForwarderAddress,
  RunnerBrowser,
  RunnerConnection,
  WorkloadRef,
} from "../runners/types.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import { BROWSER_PORT, FORWARDER_PORT } from "./spec.ts";
import { browserSupport } from "./support.ts";

export const NO_BROWSER_DOCKER = "This runner's Docker Engine isn't reachable for the browser.";

/** This machine's Host agents' browsers share one network, each unreachable from the others (inter-container off). */
export const hostBrowsersNetwork = (i: { prefix: string; sid6: string }) =>
  `${i.prefix}-${i.sid6}-host-browsers`;

/**
 * A runner's browser on its own Docker (runners spec §11). The container's start runs inside `hold`, with the network
 * it joins made and held. The server reaches the forwarder through the runner's Connection: at the container's address
 * on that network and 9410, or, when the port is published (`publish`: macOS, whose containers' addresses the host
 * can't reach, and this machine's Host), at 127.0.0.1 and the published port.
 */
export class DockerRunnerBrowser implements RunnerBrowser {
  constructor(
    private readonly d: {
      connection: Pick<RunnerConnection, "docker" | "connectTcp">;
      publish: boolean;
      /** The server and this runner, the labels of its browsers (`RunnerBrowser.identity`). */
      identity: () => Promise<BrowserOwner>;
      /** Runs `start` with the network the owner's browser joins made, and held until `start` has settled. */
      hold<T>(
        owner: WorkloadRef,
        signal: AbortSignal,
        start: (network: string) => Promise<T>,
      ): Promise<T>;
      /** The owner's browser stopped: its network goes if nothing else runs on it. Never throws. */
      release(owner: WorkloadRef): Promise<void>;
      /**
       * The server's uid when the browser runs as the server's user (this machine's Host): root is refused then. A
       * Docker runner's browser runs as the agent's ids, so only its Docker is asked.
       */
      serverUid?: number;
    },
  ) {}

  docker(): DockerClient {
    const docker = this.d.connection.docker();
    if (!docker) throw new Error(NO_BROWSER_DOCKER);
    return docker;
  }

  identity(): Promise<BrowserOwner> {
    return this.d.identity();
  }

  support(): Promise<BrowserSupport> {
    const uid = this.d.serverUid;
    // The Docker is read only when asked: root is refused before it (a runner with none throws then).
    return browserSupport({
      docker: { info: () => this.docker().info() },
      ...(uid !== undefined ? { uid } : {}),
    });
  }

  ensure<T>(
    owner: WorkloadRef,
    signal: AbortSignal,
    start: (placement: BrowserPlacement) => Promise<T>,
  ): Promise<T> {
    return this.d.hold(owner, signal, (network) => start({ network, publish: this.d.publish }));
  }

  stopped(owner: WorkloadRef): Promise<void> {
    return this.d.release(owner);
  }

  async forwarder(containerId: string): Promise<ForwarderAddress | undefined> {
    const docker = this.docker();
    const { connection } = this.d;
    if (this.d.publish) {
      const port = await docker.hostPort(containerId, BROWSER_PORT);
      return port === undefined
        ? undefined
        : { host: "127.0.0.1", port, connect: () => connection.connectTcp("127.0.0.1", port) };
    }
    // The browser is on one network, the one `ensure` named.
    const host = Object.values(await docker.containerNetworks(containerId)).find(Boolean);
    return host
      ? { host, port: FORWARDER_PORT, connect: () => connection.connectTcp(host, FORWARDER_PORT) }
      : undefined;
  }
}

/**
 * This machine's Host keeps today's browser container (runners spec §11): on one network for the Host agents'
 * browsers, made with inter-container traffic off, its forwarder published on 127.0.0.1.
 */
export function hostRunnerBrowser(d: {
  connection: Pick<RunnerConnection, "docker" | "connectTcp">;
  /** The network's name (`hostBrowsersNetwork`). */
  network: () => Promise<string>;
  /** The server and this machine's Host runner. */
  identity: () => Promise<BrowserOwner>;
  /** The server's uid: its browser runs as the server's user, so a server running as root has none. */
  serverUid: number;
}): DockerRunnerBrowser {
  const browser: DockerRunnerBrowser = new DockerRunnerBrowser({
    connection: d.connection,
    publish: true,
    identity: d.identity,
    serverUid: d.serverUid,
    // The shared network stays: it holds no /28 of an agent.
    hold: async (_owner, _signal, start) => {
      const name = await d.network();
      await browser.docker().ensureNetwork(name, { iccOff: true });
      return start(name);
    },
    release: async () => {},
  });
  return browser;
}
