import { createClaudeDriver, type DriverLog, type HarnessDriver } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import { createClaudeAdapter } from "./claude/index.ts";
import { createCodexAdapter } from "./codex/adapter.ts";
import { createHarnessRegistry } from "./registry.ts";
import type { HarnessOverrides, HarnessRegistry, ImageLabels } from "./types.ts";

/**
 * The registry of every harness Brownie knows, built once in `app.ts`. `overrides` are a test's fakes, merged over
 * the real adapters. A replaced driver also runs the credential check.
 */
export function buildHarnessRegistry(o: {
  bins: Record<HarnessId, { host: string; docker: string }>;
  log?: DriverLog;
  /** `<BROWNIE_HOME>/state`: where a file-delivered credential lives (Codex's key, spec §8.1). */
  stateDir: string;
  serverEnv?: NodeJS.ProcessEnv;
  /** What the boot probe checks the image with. */
  image: { docker: ImageLabels; ref: string };
  overrides?: HarnessOverrides;
}): HarnessRegistry {
  // The drivers take each start's transport from the agent's runner (runners spec §12.1).
  const claudeDriver: HarnessDriver = createClaudeDriver(o.log ? { log: o.log } : {});
  const claude = createClaudeAdapter({
    bins: o.bins.claude,
    driver: claudeDriver,
    verifyDriver: o.overrides?.claude?.driver ?? createClaudeDriver(),
    ...(o.serverEnv ? { serverEnv: o.serverEnv } : {}),
  });
  const codex = createCodexAdapter({
    bins: o.bins.codex,
    stateDir: o.stateDir,
    ...(o.log ? { log: o.log } : {}),
  });
  return createHarnessRegistry([claude, codex], o.overrides, {
    docker: o.image.docker,
    image: o.image.ref,
  });
}
