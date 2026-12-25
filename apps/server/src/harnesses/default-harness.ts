import type { HarnessId } from "@brownie/shared";
import type { HarnessRegistry } from "./types.ts";

/** The CPO's order: the first of these that is installed with a usable credential is the default. */
export const DEFAULT_HARNESS_ORDER: readonly HarnessId[] = ["claude", "codex", "antigravity"];

/**
 * The harness used when nothing names one: the first in `DEFAULT_HARNESS_ORDER` that is installed and has a usable
 * credential, else Claude Code (its own sign-in prompts follow).
 */
export function defaultHarness(
  harnesses: Pick<HarnessRegistry, "installed">,
  hasCredential: (id: HarnessId) => boolean,
): HarnessId {
  return DEFAULT_HARNESS_ORDER.find((h) => harnesses.installed(h) && hasCredential(h)) ?? "claude";
}
