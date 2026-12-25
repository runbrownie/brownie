import { createClaudeDriver, type DriverLog, type HarnessDriver } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import { createAgyAdapter } from "./antigravity/adapter.ts";
import type { AgyModelSource } from "./antigravity/models.ts";
import type { AgyStatusResult } from "./antigravity/sign-in/status.ts";
import { createClaudeAdapter } from "./claude/index.ts";
import type { ClaudeVerifyPlace } from "./claude/verify.ts";
import { createCodexAdapter } from "./codex/adapter.ts";
import type { CodexModelSource } from "./codex/models.ts";
import { createHarnessRegistry } from "./registry.ts";
import type { HarnessOverrides, HarnessRegistry, ImageLabels } from "./types.ts";

/**
 * The registry of every harness Brownie knows, built once in `app.ts`. `overrides` are a test's fakes, merged over
 * the real adapters. A replaced driver also runs the credential check.
 */
export function buildHarnessRegistry(o: {
  bins: Record<HarnessId, { host: string; docker: string }>;
  log?: DriverLog;
  serverEnv?: NodeJS.ProcessEnv;
  /** What the boot probe checks the image with. */
  image: { docker: ImageLabels; ref: string };
  overrides?: HarnessOverrides;
  /** Where a Claude OAuth token's check runs on this machine (runners spec §12.3). */
  claudeVerifyWhere?: () => ClaudeVerifyPlace;
  /** An API key's check (Claude, Codex) and its model list. */
  fetch?: typeof fetch;
  /** Where a Codex credential's model list comes from (runners spec §12.3). */
  codexModels?: CodexModelSource;
  /** Where an Antigravity credential's model list comes from (spec §10). */
  agyModels?: AgyModelSource;
  /** Verify of an Antigravity Google sign-in, by account key (`agyStatusCheck`). */
  agyStatus?: (accountKey: string) => Promise<AgyStatusResult>;
}): HarnessRegistry {
  // The drivers take each start's transport from the agent's runner (runners spec §12.1).
  const claudeDriver: HarnessDriver = createClaudeDriver(o.log ? { log: o.log } : {});
  const claude = createClaudeAdapter({
    bins: o.bins.claude,
    driver: claudeDriver,
    verifyDriver: o.overrides?.claude?.driver ?? createClaudeDriver(),
    ...(o.serverEnv ? { serverEnv: o.serverEnv } : {}),
    ...(o.claudeVerifyWhere ? { verifyWhere: o.claudeVerifyWhere } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  const codex = createCodexAdapter({
    bins: o.bins.codex,
    ...(o.log ? { log: o.log } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.codexModels ? { models: o.codexModels } : {}),
  });
  const antigravity = createAgyAdapter({
    bins: o.bins.antigravity,
    ...(o.log ? { log: o.log } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.agyModels ? { models: o.agyModels } : {}),
    ...(o.agyStatus ? { statusCheck: o.agyStatus } : {}),
  });
  return createHarnessRegistry([claude, codex, antigravity], o.overrides, {
    docker: o.image.docker,
    image: o.image.ref,
  });
}
