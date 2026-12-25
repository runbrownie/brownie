import {
  HARNESSES,
  type HarnessId,
  isStrictEnvDisplayName,
  type profileSummarySchema,
} from "@brownie/shared";
import type { z } from "zod";

type ProfileSummary = z.infer<typeof profileSummarySchema>;

/** A profile's secret env names for the consent note: the strict ones, then a count of the rest (never echoed). */
function secretsGranted(names: readonly string[]): string {
  const shown = names.filter(isStrictEnvDisplayName);
  const hidden = names.length - shown.length;
  if (shown.length === 0) return hidden === 1 ? "1 entry" : `${hidden} entries`;
  return hidden > 0 ? `${shown.join(", ")} and ${hidden} more` : shown.join(", ");
}

/** What a profile's agents run with beyond the spawner's own (spec §17.1a, §17.2); null for plain Claude Code auto. */
function permissionSentence(p: ProfileSummary, spawner: HarnessId | undefined): string | null {
  if (p.harness === "codex") {
    const label = HARNESSES.codex.label;
    // Kept in sync with the Codex Permissions note (spec §17.2).
    const runner = p.runner;
    if (runner?.capabilities.sandboxed === false && runner.sshUser)
      return `They run on ${label} on ${runner.label} as ${runner.sshUser}, with full access and no approval prompts.`;
    return runner?.capabilities.sandboxed === false
      ? `They run on ${label} directly on this machine, with full access and no approval prompts.`
      : `They run on ${label}, with no approval prompts. Its limits are its container and the profile's forbidden commands.`;
  }
  if (p.harness === "antigravity") {
    const label = HARNESSES.antigravity.label;
    // Spec §16 S6; the SSH sentence mirrors Codex's (CPO, PR 6 design review).
    const runner = p.runner;
    if (runner?.capabilities.sandboxed === false && runner.sshUser)
      return `They run on ${label} on ${runner.label} as ${runner.sshUser}, with no approval prompts. Their only limits are the profile's deny rules.`;
    return runner?.capabilities.sandboxed === false
      ? `They run on ${label} on the host, with no approval prompts. Their only limits are the profile's deny rules.`
      : `They run on ${label}, with no approval prompts. Its limits are its container and the profile's deny rules.`;
  }
  if (p.permissionMode === "bypass")
    return spawner && spawner !== "claude"
      ? `They run on ${HARNESSES.claude.label} without permission checks (bypass mode).`
      : "They run without permission checks (bypass mode).";
  return null;
}

/**
 * The may_spawn consent note (spec §17.3): one muted paragraph derived from the summary, ordered secrets, credential,
 * permissions. `spawner` is the harness of the agent that would spawn it. Null when the profile grants nothing more.
 */
export function consentNote(p: ProfileSummary, spawner?: HarnessId): string | null {
  const parts = [
    p.secretEnvNames.length > 0
      ? `Spawned agents get ${p.name}'s secrets: ${secretsGranted(p.secretEnvNames)}.`
      : null,
    p.credential ? `They use credential ${p.credential}.` : null,
    permissionSentence(p, spawner),
  ].filter((s): s is string => s !== null);
  return parts.length > 0 ? parts.join(" ") : null;
}
