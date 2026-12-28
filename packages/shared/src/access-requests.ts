/**
 * Access requests (spec §4, §5.6): `request_access` args, the blockers a human is told about, and the copy per
 * capability. An access request is a form request of kind `access`, so the shared shell and its view live in
 * `form-requests.ts`; this module is the leaf both it and `messaging.ts` import, so it imports nothing from them.
 */
import { z } from "zod";

export const ACCESS_CAPABILITIES = ["browser", "docker"] as const;
export type AccessCapability = (typeof ACCESS_CAPABILITIES)[number];

export const FORM_REQUEST_KINDS = ["form", "access", "delete_project"] as const;

/** The reason's collapse: whitespace runs become one space, trimmed, 1 to 500 characters (spec §4). */
export const collapsed = z
  .string()
  .transform((s) => s.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(500));

/** `request_access` args (spec §4). Only the known capabilities; anything else is refused. */
export const requestAccessArgsSchema = z
  .object({
    capability: z.enum(ACCESS_CAPABILITIES),
    reason: collapsed,
  })
  .strict();
export type RequestAccessArgs = z.infer<typeof requestAccessArgsSchema>;

/** Why a human can't approve right now (spec §5.6). `null` on the view when none applies. */
export const ACCESS_BLOCKERS = [
  "spawned",
  "browser_unsupported",
  "no_sysbox",
  "unsandboxed",
] as const;
export type AccessBlocker = (typeof ACCESS_BLOCKERS)[number];

/** Why a browser can't run here (mirrors the server's `Unsupported`). */
export const UNSUPPORTED_REASONS = ["rootless", "root", "no_browser"] as const;
export type UnsupportedReason = (typeof UNSUPPORTED_REASONS)[number];

/**
 * Why the built-in browser can't run on an agent's runner, in a sentence (CPO clarification 55): the runner's label and
 * only the condition that failed. `runner` is the label as people read it ("gpu-box"); the other two conditions don't name it.
 */
export function browserUnsupportedLine(
  reason: UnsupportedReason,
  runner: string | undefined,
): string {
  switch (reason) {
    case "no_browser":
      return "The built-in browser needs a Docker runner.";
    case "root":
      return "The built-in browser can't run while Brownie runs as root.";
    case "rootless":
      return `The built-in browser can't run on ${runner ?? "this runner"}: its Docker is rootless.`;
  }
}

/** A resolved access request: granted now, or already on before the human answered. */
export const accessOutcomeSchema = z.enum(["approved", "already_on"]);
export type AccessOutcome = z.infer<typeof accessOutcomeSchema>;

/** "the Browser" / "Docker inside": the name in "Asked for …", "asked for …" and "Needs …" and in the resolved entries. */
export function capabilityName(c: AccessCapability): string {
  return c === "browser" ? "the Browser" : "Docker inside";
}

/** A form request's states once it is no longer open (every state but `open`). */
export type ResolvedFormState = "answered" | "provided" | "declined" | "expired" | "withdrawn";

const RESOLVED_WORD = {
  answered: "Answered",
  provided: "Provided",
  declined: "Declined",
  expired: "Expired",
  withdrawn: "Withdrawn",
} as const satisfies Record<ResolvedFormState, string>;

/** The word a resolved form request wears (the Inbox row, the polite announcement): "Answered", "Provided", … */
export function formStateWord(state: ResolvedFormState): string {
  return RESOLVED_WORD[state];
}

/** An access request's word once resolved: "Approved" or "Already on" when answered, else its state's own word. */
export function accessOutcomeWord(
  state: ResolvedFormState,
  outcome: AccessOutcome | null | undefined,
): string {
  if (state !== "answered") return RESOLVED_WORD[state];
  return outcome === "already_on" ? "Already on" : "Approved";
}

/** The card's heading: "Browser" / "Docker inside". */
export function capabilityHeading(c: AccessCapability): string {
  return c === "browser" ? "Browser" : "Docker inside";
}

/** What approving gives, one item per line of the card's list (spec §5.6, §8.1). */
export function approvingGives(c: AccessCapability): string[] {
  return c === "browser"
    ? [
        "its own browser that people can watch and take over",
        "a profile that stays with the agent",
        "a restart when it's idle",
      ]
    : [
        "its own isolated Docker",
        "disk use in a folder next to its workspace, with no size limit",
        "a restart when it's idle",
      ];
}

/** The human-facing sentence for a blocker (spec §5.6). Never the agent-facing text. */
export function blockerLine(
  blocker: AccessBlocker,
  handle: string,
  unsupported?: UnsupportedReason,
  /** The agent's runner as people read it, for the browser line. */
  runner?: string,
): string {
  switch (blocker) {
    case "spawned":
      return `${handle} is a spawned agent, so its settings can't change.`;
    case "browser_unsupported":
      return browserUnsupportedLine(unsupported ?? "rootless", runner);
    case "no_sysbox":
      return "This host has no Sysbox, so Docker inside can't run.";
    case "unsandboxed":
      return `${handle} runs on this machine and already has Docker.`;
  }
}
