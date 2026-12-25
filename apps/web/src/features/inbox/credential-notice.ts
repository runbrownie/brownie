import { signInLostKind, signInLostTitle } from "@brownie/shared";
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
  // Runners spec §10.3, T-23 §16 M6: a lost sign-in's item (per kind) exists only while it is lost; its body is the
  // count.
  const lost = signInLostKind(item.notice);
  if (c && lost) return { tone: "crimson", text: signInLostTitle(lost, c.name) };
  if (!c?.current) return { tone: "muted", text: "Signed in again" };
  const ex = expiryState(c.expiresAt, now);
  return ex.tone === "none"
    ? { tone: "muted", text: item.preview }
    : { tone: ex.tone, text: ex.text };
}
