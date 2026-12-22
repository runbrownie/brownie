import type { DockerClient } from "../runtime/docker/client.ts";

export type Unsupported = "rootless" | "root";

/**
 * Where the built-in browser can run on a runner whose Isolation has it (`capabilities.browser`, runners spec §11):
 * never with the server running as root, nor on a rootless Docker. Root is checked before Docker is asked.
 */
export async function browserSupport(d: {
  docker: Pick<DockerClient, "info">;
  uid: number;
}): Promise<{ ok: true } | { ok: false; reason: Unsupported }> {
  if (d.uid === 0) return { ok: false, reason: "root" };
  if ((await d.docker.info()).rootless) return { ok: false, reason: "rootless" };
  return { ok: true };
}
