import type { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";

/** A pull of a moving tag gives up after this long. */
const PULL_BUDGET_MS = 15 * 60_000;
/** Only Brownie's own images are refreshed; an image an operator set is theirs. */
const BROWNIE_IMAGES = "ghcr.io/usebrownie/brownie/";

/**
 * T-12: a server running from `main` (no release tag) tracks the images CI publishes at `:main`, which move. At boot, in
 * the background, each of Brownie's own `:main` images is pulled so the next start has the latest. Failures are
 * logged and never block or fail anything: an agent starts on whatever image is local.
 */
export async function refreshMainImages(
  containers: Pick<ContainerManager, "pullLatest">,
  refs: string[],
  log: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void },
): Promise<void> {
  for (const image of new Set(refs)) {
    if (!image.startsWith(BROWNIE_IMAGES) || !image.endsWith(":main")) continue;
    try {
      await containers.pullLatest(image, AbortSignal.timeout(PULL_BUDGET_MS));
      log.info({ image }, "refreshed the main image");
    } catch (err) {
      log.warn({ image, err }, "refreshing the main image failed; agents use the local copy");
    }
  }
}
