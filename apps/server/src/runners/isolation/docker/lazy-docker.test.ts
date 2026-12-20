import { expect, test } from "vitest";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { FakeDockerClient } from "../../../runtime/docker/testing/fake-docker.ts";
import { lazyDocker, NO_DOCKER_CLIENT } from "./lazy-docker.ts";

test("each call goes to the Connection's client of that moment, and none rejects with the unreachable message", async () => {
  const first = new FakeDockerClient();
  const second = new FakeDockerClient();
  first.images.set("img", { id: "sha256:one", labels: {} });
  second.images.set("img", { id: "sha256:two", labels: {} });
  let now: DockerClient | undefined = first;
  const docker = lazyDocker({ docker: () => now });

  expect(await docker.imageId("img")).toBe("sha256:one");
  // A reconnect replaced the client: the same lazy client follows it.
  now = second;
  expect(await docker.imageId("img")).toBe("sha256:two");
  expect(first.ops()).toEqual(["imageId"]);
  expect(second.ops()).toEqual(["imageId"]);

  // Unreachable: a rejection, never a throw at the call.
  now = undefined;
  const call = docker.imageId("img");
  await expect(call).rejects.toThrow(NO_DOCKER_CLIENT);
  // Awaiting the client itself is no call (it isn't a thenable).
  expect(await Promise.resolve(docker)).toBe(docker);
});
