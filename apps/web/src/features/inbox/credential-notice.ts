import { SIGN_IN_LOST_NOTICE } from "@brownie/shared";
import { deletedName } from "@/features/sessions/copy";
import { expiryState } from "@/features/settings/sign-in/expiry";
import type { InboxItem } from "./api";

/**
 * What a Brownie notice is about: the agent's `@handle`, a deleted session's marked name (no `@`, B4 Q117), or a
 * credential's name (mono, no `@`).
 */
export function aboutOf(item: InboxItem): string | undefined {
  return item.link.kind === "credential"
    ? item.link.name
    : typeof item.about === "string"
      ? item.deleted
        ? deletedName(item.about)
        : `@${item.about}`
      : item.about?.private.ownerLabel;
}

export type CredentialLine = { tone: "muted" | "warning" | "crimson"; text: string };

/** A credential item's live state line (spec §8.6): from `expiresAt` against `now`, never the stored
 *  body. `now` is a parameter so a memoised row computes from its prop only. */
export function credentialLine(item: InboxItem, now: Date): CredentialLine {
  const c = item.credential;
  // Runners spec §10.3: a lost ChatGPT sign-in's item exists only while it is lost; its body is the count.
  if (c && item.notice === SIGN_IN_LOST_NOTICE)
    return { tone: "crimson", text: `ChatGPT sign-in for ${c.name} expired` };
  if (!c?.current) return { tone: "muted", text: "Signed in again" };
  const ex = expiryState(c.expiresAt, now);
  return ex.tone === "none"
    ? { tone: "muted", text: item.preview }
    : { tone: ex.tone, text: ex.text };
}
