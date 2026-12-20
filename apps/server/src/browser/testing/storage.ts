import { ThisMachineConnection } from "../../runners/connection/this-machine.ts";
import type { RunnerBrowser } from "../../runners/types.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import { hostRunnerBrowser } from "../runner-browser.ts";
import type { BrowserStorage } from "../spec.ts";

/** A test agent's browser storage on this machine's Host: its folder, and a profile volume named for the test. */
export const profileOf = (ref: string) => `tl-test-browser-${ref}`;

/** The Host browsers' network on a test's Docker. */
export const TEST_HOST_BROWSERS = "tl-test-host-browsers";

export const folderStorage = (
  folder: string,
  profile = profileOf("ref"),
): BrowserStorage & { serverId: string; ownerId: string; ownerRef: string } => ({
  serverId: "00000000-0000-4000-8000-000000000000",
  ownerId: "owner-1",
  ownerRef: "owner-ref",
  profile,
  files: { kind: "folder", path: folder },
});

/**
 * This machine's Host runner's browser on a test's Docker (today's container, its port published on 127.0.0.1),
 * reaching the forwarder through this machine's Connection: a loopback connect.
 */
export const thisMachineBrowser = (docker: DockerClient): RunnerBrowser =>
  hostRunnerBrowser({
    connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
    network: async () => TEST_HOST_BROWSERS,
  });
