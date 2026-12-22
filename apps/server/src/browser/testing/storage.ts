import { ThisMachineConnection } from "../../runners/connection/this-machine.ts";
import type { BrowserOwner, RunnerBrowser } from "../../runners/types.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import { hostRunnerBrowser } from "../runner-browser.ts";
import { type BrowserStorage, browserOwnerLabels, LABEL_BROWSER_OF } from "../spec.ts";

/** A test agent's browser storage on this machine's Host: its folder, and a profile volume named for the test. */
export const profileOf = (ref: string) => `tl-test-browser-${ref}`;

/** The Host browsers' network on a test's Docker. */
export const TEST_HOST_BROWSERS = "tl-test-host-browsers";

/** A test browser's server and runner (its labels): the server is `folderStorage`'s. */
export const TEST_BROWSER_OWNER: BrowserOwner = {
  serverId: "00000000-0000-4000-8000-000000000000",
  runnerId: "00000000-0000-4000-8000-0000000000a1",
};

/** The labels of an agent's browser container or profile volume of `owner` (the test's server and Host runner). */
export const browserLabelsOf = (
  agentId: string,
  owner: BrowserOwner = TEST_BROWSER_OWNER,
): Record<string, string> => ({ ...browserOwnerLabels(owner), [LABEL_BROWSER_OF]: agentId });

export const folderStorage = (
  folder: string,
  profile = profileOf("ref"),
): BrowserStorage & { serverId: string; ownerId: string; ownerRef: string } => ({
  serverId: TEST_BROWSER_OWNER.serverId,
  ownerId: "owner-1",
  ownerRef: "owner-ref",
  profile,
  files: { kind: "folder", path: folder },
});

/**
 * This machine's Host runner's browser on a test's Docker (today's container, its port published on 127.0.0.1),
 * reaching the forwarder through this machine's Connection: a loopback connect. Its browsers are labelled with `owner`
 * (the test's server and Host runner by default).
 */
export const thisMachineBrowser = (
  docker: DockerClient,
  owner: BrowserOwner = TEST_BROWSER_OWNER,
  /** The server's uid, which its Host browsers run as (0: root, which has none). */
  serverUid = 1000,
): RunnerBrowser =>
  hostRunnerBrowser({
    connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
    network: async () => TEST_HOST_BROWSERS,
    identity: async () => owner,
    serverUid,
  });
