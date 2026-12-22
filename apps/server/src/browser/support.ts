import type { UnsupportedReason } from "@brownie/shared";
import type { BrowserSupport } from "../runners/types.ts";
import type { DockerClient } from "../runtime/docker/client.ts";

export type Unsupported = UnsupportedReason;

/**
 * Where the built-in browser can run on a runner whose Isolation has it (`capabilities.browser`, runners spec §11): never
 * on a rootless Docker. With `uid` (this machine's Host, whose browser runs as the server's user), never with the server
 * running as root either; root is checked before Docker is asked.
 */
export async function browserSupport(d: {
  docker: Pick<DockerClient, "info">;
  uid?: number;
}): Promise<BrowserSupport> {
  if (d.uid === 0) return { ok: false, reason: "root" };
  if ((await d.docker.info()).rootless) return { ok: false, reason: "rootless" };
  return { ok: true };
}
