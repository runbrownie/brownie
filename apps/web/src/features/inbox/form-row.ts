import {
  accessOutcomeWord,
  capabilityHeading,
  capabilityName,
  formStateWord,
  secretsAsked,
} from "@brownie/shared";
import { visibleControls } from "@/components/untrusted-text";
import { formatClockTime } from "@/features/session/format";
import type { InboxItem } from "./api";

type FormInfo = NonNullable<InboxItem["form"]>;

/**
 * A form request's row line (Chief of Staff design §10.4), from the state the server sends (an overdue open request
 * already reads expired): "Asked for a secret" / "Asked for 2 secrets" for a form whose every field is a secret
 * (`secretsAsked`), else "Asked for some details"; once resolved, "Answered · 11:53", "Provided · 11:53", "Declined · 11:54", "Withdrawn · 12:10" or "Expired · 10:22" (call 2: a time on every state); an access request's names its capability, "Approved · Browser · 11:53".
 */
export function formLine(form: FormInfo, now: Date): string {
  const at = form.resolvedAt ? ` · ${formatClockTime(form.resolvedAt, now)}` : "";
  // A request to delete a project names it only once it is resolved: "Approved · Delete Brownie · 11:53".
  if (form.kind === "delete_project")
    return form.state === "open"
      ? "Asked to delete a project"
      : `${accessOutcomeWord(form.state, null)} · Delete ${visibleControls(form.projectName ?? "")}${at}`;
  const access = form.kind === "access" && form.capability ? capabilityName(form.capability) : null;
  if (form.state === "open")
    return `Asked for ${access ?? secretsAsked(form.fieldCount, form.secretFieldCount) ?? "some details"}`;
  // An access request says its outcome's own words ("Approved", "Already on"), never "Answered".
  const word = access ? accessOutcomeWord(form.state, form.outcome) : formStateWord(form.state);
  // An expired request's time is when it expired (created_at + 24h, the server's resolvedAt for it).
  // An access request names its capability, as its history entry does: "Approved · Browser · 11:53".
  const head = access && form.capability ? `${word} · ${capabilityHeading(form.capability)}` : word;
  return `${head}${at}`;
}

/** The requester of a `form_requested` item: its ref (the item's link) and, for a Chief of Staff the viewer can't
 *  see, its owner label. */
export function requesterOf(
  item: InboxItem,
): { ref: string; ownerLabel?: string | undefined } | undefined {
  if (!item.form || item.link.kind !== "session") return undefined;
  const ownerLabel = typeof item.about === "object" ? item.about.private.ownerLabel : undefined;
  return { ref: item.link.agentRef, ownerLabel };
}
