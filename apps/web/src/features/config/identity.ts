import {
  type AgentConfigResponse,
  type ConfigureAgentBody,
  createAgentBodySchema,
  handleSchema,
  MSG,
} from "@brownie/shared";
import type { ManagerRef } from "@/features/agents/identity";
import { FORM_MSG } from "@/lib/form-messages.ts";

/** The identity Configure edits (spec §13.3a): the DB row and its principal, never a config file. */
export type IdentityValues = {
  displayName: string;
  handle: string;
  description: string;
  reportsTo: ManagerRef;
  color: number | null;
};
export type IdentityKey = keyof IdentityValues;
export const IDENTITY_KEYS: readonly IdentityKey[] = [
  "displayName",
  "handle",
  "description",
  "reportsTo",
  "color",
];

/** The identity slice of the agent's Configure draft. */
export type IdentityDraft = {
  /** The agent being configured. */
  agentRef: string;
  /** The agent is a spawned (ephemeral) one: its runner is its spawner's. */
  spawned?: boolean;
  /** The values as edited (the saved ones while clean). */
  values: IdentityValues;
  /** The values the edit is compared against: the saved identity. */
  saved: IdentityValues;
  set: <K extends IdentityKey>(k: K, v: IdentityValues[K]) => void;
  /** The fields that differ from `saved`, in form order; a field put back is no change. */
  changed: IdentityKey[];
  /**
   * The last refused save's field messages (a client check before sending, or the server's: "Handle taken."). A new
   * object per refusal, so the section can move focus to the field each time.
   */
  refused: { fields: Partial<Record<IdentityKey, string>> } | null;
  /** A write of the identity alone is in flight (the rename's Undo): the fields stay, read-only, and `set` is ignored. */
  busy?: boolean;
};

/** The loaded identity as the form edits it: the manager by its ref. */
export const identityValues = (v: AgentConfigResponse["identity"]["values"]): IdentityValues => ({
  displayName: v.displayName,
  handle: v.handle,
  description: v.description,
  reportsTo: v.reportsTo.ref,
  color: v.color,
});

export const changedKeys = (values: IdentityValues, base: IdentityValues): IdentityKey[] =>
  IDENTITY_KEYS.filter((k) => values[k] !== base[k]);

const HANDLE_SYNTAX: readonly string[] = [MSG.handleChars, MSG.handleEnds];

/** A field's client check (the server's rules, with the form's copy); undefined when it passes. */
export function identityCheck(k: IdentityKey, v: IdentityValues): string | undefined {
  switch (k) {
    case "displayName":
      if (createAgentBodySchema.shape.displayName.safeParse(v.displayName).success) return;
      return v.displayName.trim() === "" ? FORM_MSG.enterDisplayName : FORM_MSG.displayNameLength;
    case "handle": {
      const r = handleSchema.safeParse(v.handle);
      if (r.success) return;
      const m = r.error.issues[0]?.message ?? FORM_MSG.handleSyntax;
      return HANDLE_SYNTAX.includes(m) ? FORM_MSG.handleSyntax : m;
    }
    case "description":
      return createAgentBodySchema.shape.description.safeParse(v.description).success
        ? undefined
        : FORM_MSG.descriptionLength;
    case "reportsTo":
      return v.reportsTo === "" ? FORM_MSG.chooseManager : undefined;
    default:
      return undefined;
  }
}

type IdentityBody = NonNullable<ConfigureAgentBody["identity"]>;

/** The identity part of a configure body: the changed fields only, with the version they were read at. */
export function identityBody(
  values: IdentityValues,
  changed: readonly IdentityKey[],
  version: string,
): IdentityBody {
  const out: Record<string, unknown> = { version };
  for (const k of changed) out[k] = values[k];
  return out as IdentityBody;
}
