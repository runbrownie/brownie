import type { DockerClient } from "../../../runtime/docker/client.ts";
import type { RunnerConnection } from "../../types.ts";

/** A Docker call on a runner whose Connection has no Docker Engine right now (not connected, or none there). */
export const NO_DOCKER_CLIENT = "This runner's Docker Engine isn't reachable.";

/**
 * The runner's Docker Engine as one long-lived client, for what holds a client for good (its `ContainerManager`): each
 * call goes to the Connection's client of that moment, so an SSH runner's reconnect (a new client) is followed. A call
 * while the Connection has none rejects with `NO_DOCKER_CLIENT`.
 */
export function lazyDocker(connection: Pick<RunnerConnection, "docker">): DockerClient {
  return new Proxy({} as DockerClient, {
    get(_target, prop) {
      // Not a thenable, nor anything but the client's methods.
      if (typeof prop !== "string" || prop === "then") return undefined;
      return (...args: unknown[]) => {
        const docker = connection.docker();
        if (!docker) return Promise.reject(new Error(NO_DOCKER_CLIENT));
        const method = (docker as unknown as Record<string, unknown>)[prop];
        if (typeof method !== "function")
          return Promise.reject(new Error(`The Docker client has no ${prop}.`));
        return method.apply(docker, args);
      };
    },
  });
}
