import type {
  BrowserPlacement,
  ForwarderAddress,
  RunnerBrowser,
  RunnerConnection,
  WorkloadRef,
} from "../runners/types.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import { BROWSER_PORT, FORWARDER_PORT } from "./spec.ts";

export const NO_BROWSER_DOCKER = "This runner's Docker Engine isn't reachable for the browser.";

/** This machine's Host agents' browsers share one network, each unreachable from the others (inter-container off). */
export const hostBrowsersNetwork = (i: { prefix: string; sid6: string }) =>
  `${i.prefix}-${i.sid6}-host-browsers`;

/**
 * A runner's browser on its own Docker (runners spec §11). The container joins `network`'s answer. The server reaches
 * the forwarder through the runner's Connection: at the container's address on that network and 9410, or, when the
 * port is published (`publish`: macOS, whose containers' addresses the host can't reach, and this machine's Host), at
 * 127.0.0.1 and the published port.
 */
export class DockerRunnerBrowser implements RunnerBrowser {
  constructor(
    private readonly d: {
      connection: Pick<RunnerConnection, "docker" | "connectTcp">;
      publish: boolean;
      /** The network the owner's browser joins, ready to be joined. */
      network(owner: WorkloadRef, signal: AbortSignal): Promise<string>;
    },
  ) {}

  docker(): DockerClient {
    const docker = this.d.connection.docker();
    if (!docker) throw new Error(NO_BROWSER_DOCKER);
    return docker;
  }

  async ensure(owner: WorkloadRef, signal: AbortSignal): Promise<BrowserPlacement> {
    return { network: await this.d.network(owner, signal), publish: this.d.publish };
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
}): DockerRunnerBrowser {
  const browser: DockerRunnerBrowser = new DockerRunnerBrowser({
    connection: d.connection,
    publish: true,
    network: async () => {
      const name = await d.network();
      await browser.docker().ensureNetwork(name, { iccOff: true });
      return name;
    },
  });
  return browser;
}
