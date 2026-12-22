import type { HarnessEvent } from "@brownie/shared";
import type { DriverLog } from "../process-support.ts";
import type { HarnessDriver } from "../types.ts";
import { CodexProcess } from "./process.ts";

/**
 * `codex app-server` with every feature Brownie doesn't use turned off. `config.toml` turns them off too; the flags
 * hold even if that file is wrong (belt and braces, spec §13.2).
 */
export const CODEX_APP_SERVER_ARGS: readonly string[] = [
  "app-server",
  ...[
    "plugins",
    "remote_plugin",
    "apps",
    "goals",
    "image_generation",
    "browser_use",
    "computer_use",
    "memories",
  ].flatMap((feature) => ["--disable", feature]),
];

/**
 * Spec §12.3: a thread with no rollout (F5: it never had a turn, or its files are gone) can never be resumed. Codex
 * answers `thread/resume` with -32600 "no rollout found for thread id …".
 */
export function isCodexResumeUnrecoverable(e: Extract<HarnessEvent, { type: "error" }>): boolean {
  return e.source === "resume" && /no rollout found/i.test(e.message);
}

/** `codex app-server` over the transport each start hands it (the agent's runner). */
export function createCodexDriver(d: { log: DriverLog }): HarnessDriver {
  return {
    start(spec, opts) {
      if (opts.fork && !("threadId" in opts.fork))
        throw new Error("Codex forks from a thread, not a Claude Code snapshot");
      return new CodexProcess(spec, opts, opts.transport(spec, [...CODEX_APP_SERVER_ARGS]), d.log);
    },
  };
}
